import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SimulateRequest } from '@relay/contract';
import { loadCatalog } from '@relay/engine';
import { DEFAULT_STEP_CEILING, simulateRequest, type SimulationEvent } from '../../src/index.js';

const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const request = (extra: Record<string, unknown> = {}) =>
  SimulateRequest.parse({
    definition: {
      id: 'wf_req',
      name: 'req',
      trigger: { type: 'manual' },
      entry: 'say',
      limits: { max_steps: 5 },
      nodes: [
        {
          id: 'say',
          type: 'notify',
          params: { channel: 'chat', to: '#c', message: 'hi {{trigger.body.name}}' },
          next: null,
        },
      ],
    },
    ...extra,
  });
const options = { validation: {}, stepCeiling: DEFAULT_STEP_CEILING };

describe('simulateRequest', () => {
  it('REQ-333: runs a request in the caller’s own process, streaming each event', async () => {
    const seen: SimulationEvent[] = [];
    const result = await simulateRequest(catalog, request({ trigger: { body: { name: 'Ada' } } }), {
      ...options,
      onEvent: (e) => seen.push(e),
    });
    if (!result.ok) throw new Error(result.refusal.message);
    expect(result.events.map((e) => e.type)).toEqual(['step', 'end']);
    expect(seen).toEqual(result.events);
    expect(result.events.at(-1)).toMatchObject({ type: 'end', status: 'succeeded' });
  });

  it('REQ-333: refuses as the api does, before any step runs', async () => {
    const dangling = request();
    const bad = await simulateRequest(
      catalog,
      {
        ...dangling,
        definition: {
          ...dangling.definition,
          nodes: dangling.definition.nodes.map((n) => ({ ...n, next: 'nowhere' })),
        },
      },
      options,
    );
    expect(bad).toMatchObject({ ok: false, refusal: { code: 'dangling_reference' } });
    const stop = await simulateRequest(catalog, request({ stop_after: 'ghost' }), options);
    expect(stop).toEqual({
      ok: false,
      refusal: {
        code: 'invalid_request',
        message: 'stop_after names no node: ghost',
        details: [
          {
            code: 'invalid_request',
            path: 'stop_after',
            message: 'names no node of the definition',
          },
        ],
      },
    });
  });
});
