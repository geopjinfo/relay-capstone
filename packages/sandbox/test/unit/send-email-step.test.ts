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

const unused: CodeRunner = { run: () => Promise.reject(new Error('code runner was called')) };

const request = (to: string) =>
  SimulateRequest.parse({
    definition: {
      id: 'wf_sim_email',
      name: 'sim email',
      trigger: { type: 'manual' },
      entry: 'mail',
      limits: { max_steps: 5 },
      nodes: [
        {
          id: 'mail',
          type: 'send_email',
          params: { to, subject: 'Hello\nthere', text: 'Your order shipped.' },
          next: null,
        },
      ],
    },
    trigger: { body: {} },
  });

const options = {
  validation: {},
  stepCeiling: DEFAULT_STEP_CEILING,
  code: { extension, runner: unused, runCreatedAtMs: 0 },
};

describe('send_email in the simulator (REQ-626)', () => {
  it('REQ-626: the simulator records the email it would send and sends nothing', async () => {
    const result = await simulateRequest(catalogs.pack, request('ana@example.com'), options);
    if (!result.ok) throw new Error(result.refusal.message);
    expect(result.events[0]).toMatchObject({
      node_type: 'send_email',
      status: 'succeeded',
      output: { delivered: true, transport: 'simulated' },
    });
    expect(JSON.stringify(result.events[0])).toContain('ana@example.com');
    expect(result.events.at(-1)).toMatchObject({ type: 'end', status: 'succeeded' });
  });

  it('REQ-626: a bad address fails the simulated step as the worker would', async () => {
    const result = await simulateRequest(
      catalogs.pack,
      request('ana@example.com, bo@x.io'),
      options,
    );
    if (!result.ok) throw new Error(result.refusal.message);
    expect(result.events.at(-1)).toMatchObject({
      type: 'end',
      status: 'failed',
      error: { code: 'invalid_email' },
    });
  });

  it('REQ-626: without the extension the simulator refuses a send_email step, as publish does', async () => {
    const result = await simulateRequest(catalogs.pack, request('ana@example.com'), {
      validation: {},
      stepCeiling: DEFAULT_STEP_CEILING,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal.details[0]).toMatchObject({ code: 'invalid_node_type' });
  });
});
