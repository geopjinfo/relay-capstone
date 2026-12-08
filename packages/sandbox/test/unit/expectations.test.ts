import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadCatalogs } from '@relay/engine';
import { expectationMismatches, sendingNodeIds, type SimulationEvent } from '../../src/index.js';

const raw: unknown = JSON.parse(
  readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
);
const { pack, extension } = loadCatalogs(raw, { extension: true });

const step = (
  node_id: string,
  status: 'succeeded' | 'failed' | 'retry' | 'waiting',
  output?: unknown,
): SimulationEvent => ({
  type: 'step',
  seq: 1,
  node_id,
  node_type: 'notify',
  attempt: 1,
  status,
  input: {},
  ...(output === undefined ? {} : { output }),
  sent: [],
  at_ms: 0,
});
const end = (status: 'succeeded' | 'failed' | 'stopped' | 'cancelled'): SimulationEvent => ({
  type: 'end',
  status,
  steps_executed: 0,
  at_ms: 0,
});

describe('test case expectations (REQ-337)', () => {
  it('REQ-337: with no expect, a run passes only when it ends succeeded or stopped', () => {
    const none = new Set<string>();
    expect(expectationMismatches([end('succeeded')], undefined, none)).toEqual([]);
    expect(expectationMismatches([end('stopped')], undefined, none)).toEqual([]);
    expect(expectationMismatches([end('failed')], undefined, none)).toEqual([
      'status: expected succeeded or stopped, got failed',
    ]);
    expect(expectationMismatches([], undefined, none)).toEqual([
      'status: expected succeeded or stopped, got no end',
    ]);
  });

  it('REQ-337: an expected failure passes; path counts succeeded steps only, retries and waits left out', () => {
    const events = [
      step('read', 'waiting'),
      step('read', 'succeeded'),
      step('send', 'retry'),
      step('send', 'failed'),
      end('failed'),
    ];
    expect(
      expectationMismatches(events, { status: 'failed', path: ['read'] }, new Set(['send'])),
    ).toEqual([]);
    expect(expectationMismatches(events, { path: [] }, new Set())).toEqual([
      'path: expected (none), got read',
    ]);
  });

  it('REQ-337: sends count tried side effects, a refused one included, and never a GET', () => {
    const definition = {
      nodes: [
        { id: 'look', type: 'http_request', params: { method: 'GET' } },
        { id: 'post', type: 'http_request', params: { method: 'POST' } },
        { id: 'tell', type: 'notify' },
        { id: 'check', type: 'condition' },
        { id: 'mail', type: 'send_email' },
      ],
    };
    const sending = sendingNodeIds(definition, pack, extension);
    expect([...sending].sort()).toEqual(['mail', 'post', 'tell']);
    // Without the extension catalog an extension node is unknown, so it isn't a send.
    expect([...sendingNodeIds(definition, pack)].sort()).toEqual(['post', 'tell']);
    const events = [
      step('look', 'succeeded'),
      step('check', 'succeeded'),
      step('post', 'retry'),
      step('post', 'failed'),
      end('failed'),
    ];
    expect(expectationMismatches(events, { sends: ['post'] }, sending)).toEqual([]);
    expect(expectationMismatches(events, { sends: ['post', 'tell'] }, sending)).toEqual([
      'sends: expected post, tell, got post',
    ]);
  });

  it("REQ-337: outputs match a subset of the node's last succeeded output, arrays whole", () => {
    const events = [
      step('ai', 'succeeded', { category: 'refund', tags: ['a', 'b'], meta: { score: 1, x: 2 } }),
      step('ai', 'succeeded', { category: 'other', tags: ['a', 'b'], meta: { score: 1, x: 2 } }),
      end('succeeded'),
    ];
    const none = new Set<string>();
    expect(
      expectationMismatches(
        events,
        { outputs: { ai: { category: 'other', meta: { score: 1 } } } },
        none,
      ),
    ).toEqual([]);
    expect(
      expectationMismatches(events, { outputs: { ai: { category: 'refund' } } }, none),
    ).toEqual(['outputs.ai: expected it to contain {"category":"refund"}']);
    expect(expectationMismatches(events, { outputs: { ai: { tags: ['a'] } } }, none)).toHaveLength(
      1,
    );
    expect(expectationMismatches(events, { outputs: { gone: {} } }, none)).toEqual([
      'outputs.gone: the node never succeeded',
    ]);
  });

  it('REQ-337: a long path or output is cut, so one mismatch line stays short', () => {
    const ids = Array.from({ length: 50 }, (_, i) => `node_${String(i)}_${'x'.repeat(190)}`);
    const [line] = expectationMismatches(
      [end('succeeded')],
      { path: ids, outputs: { [ids[0] ?? '']: { blob: 'y'.repeat(5000) } } },
      new Set(),
    );
    expect(line).toMatch(/ and 30 more, got \(none\)$/);
    expect(line?.length).toBeLessThan(20 * 220);
    const all = expectationMismatches(
      [end('succeeded')],
      { path: ids, outputs: { [ids[0] ?? '']: { blob: 'y'.repeat(5000) } } },
      new Set(),
    );
    expect(all.every((l) => l.length < 5000)).toBe(true);
  });
});
