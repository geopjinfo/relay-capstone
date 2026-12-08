import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SimulateRequest } from '@relay/contract';
import { loadCatalogs, type CodeRunner } from '@relay/engine';
import { DEFAULT_STEP_CEILING, simulateRequest } from '../../src/index.js';

const raw: unknown = JSON.parse(
  readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
);
const catalogs = loadCatalogs(raw, { extension: true });
const extension = catalogs.extension;
if (extension === null) throw new Error('extension catalog not loaded');

// Waiting runs no code; a runner that would fail proves it isn't asked.
const unused: CodeRunner = { run: () => Promise.reject(new Error('code runner was called')) };
const options = {
  validation: {},
  stepCeiling: DEFAULT_STEP_CEILING,
  code: { extension, runner: unused, runCreatedAtMs: 0 },
};

const request = (fixtures: Record<string, unknown>, onTimeout?: 'continue') =>
  SimulateRequest.parse({
    definition: {
      id: 'wf_sim_wait',
      name: 'sim wait',
      trigger: { type: 'manual' },
      entry: 'reply',
      limits: { max_steps: 5 },
      nodes: [
        {
          id: 'reply',
          type: 'wait_event',
          params: {
            event: 'customer.reply',
            key: '{{trigger.body.order_id}}',
            timeout_seconds: 60,
            ...(onTimeout === undefined ? {} : { on_timeout: onTimeout }),
          },
          next: 'tell',
        },
        {
          id: 'tell',
          type: 'notify',
          params: { channel: 'chat', to: '#support', message: '{{nodes.reply.output.received}}' },
          next: null,
        },
      ],
    },
    trigger: { body: { order_id: 'ord_1' } },
    ...fixtures,
  });

describe('wait_event in the simulator (REQ-284, REQ-344)', () => {
  it('REQ-344: a wait parks, then resumes with the fixture payload under the resolved key', async () => {
    const result = await simulateRequest(
      catalogs.pack,
      request({ events: { reply: { payload: { photo: 'cracked case' } } } }),
      options,
    );
    if (!result.ok) throw new Error(result.refusal.message);
    expect(
      result.events.map((e) => (e.type === 'step' ? `${e.node_id}:${e.status}` : e.type)),
    ).toEqual(['reply:waiting', 'reply:succeeded', 'tell:succeeded', 'end']);
    expect(result.events[1]).toMatchObject({
      output: {
        received: true,
        event: 'customer.reply',
        key: 'ord_1',
        payload: { photo: 'cracked case' },
        received_at: '2026-01-01T00:00:00.000Z',
      },
    });
    expect(result.events.at(-1)).toMatchObject({ type: 'end', status: 'succeeded' });
  });

  it('REQ-344: with no fixture the event arrives with an empty payload', async () => {
    const result = await simulateRequest(catalogs.pack, request({}), options);
    if (!result.ok) throw new Error(result.refusal.message);
    expect(result.events[1]).toMatchObject({ output: { received: true, payload: {} } });
  });

  it('REQ-344: an entry without a payload delivers null, as a delivery without one does', async () => {
    const result = await simulateRequest(
      catalogs.pack,
      request({ events: { reply: {} } }),
      options,
    );
    if (!result.ok) throw new Error(result.refusal.message);
    expect(result.events[1]).toMatchObject({ output: { received: true, payload: null } });
  });

  it('REQ-344: a fixture payload must be a JSON object, as POST /wait-events takes', () => {
    expect(() => request({ events: { reply: { payload: 'text' } } })).toThrow();
    expect(() => request({ events: { reply: { payload: [1] } } })).toThrow();
  });

  it('REQ-344: a timeout fails the run after the wait, or continues when the node says so', async () => {
    const failed = await simulateRequest(
      catalogs.pack,
      request({ events: { reply: 'timeout' } }),
      options,
    );
    if (!failed.ok) throw new Error(failed.refusal.message);
    expect(failed.events.at(-2)).toMatchObject({
      node_id: 'reply',
      status: 'failed',
      error: { code: 'wait_timed_out' },
      at_ms: 60_000,
    });
    expect(failed.events.at(-1)).toMatchObject({
      type: 'end',
      status: 'failed',
      node_id: 'reply',
      error: { code: 'wait_timed_out' },
    });

    const continued = await simulateRequest(
      catalogs.pack,
      request({ events: { reply: 'timeout' } }, 'continue'),
      options,
    );
    if (!continued.ok) throw new Error(continued.refusal.message);
    expect(continued.events[1]).toMatchObject({
      output: { received: false, payload: null, received_at: null },
    });
    expect(continued.events.at(-1)).toMatchObject({ type: 'end', status: 'succeeded' });
  });
});
