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

const request = (to: string, credential: unknown = { $secret: 'RESEND_KEY' }) =>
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
          params: {
            to,
            subject: 'Hello\nthere',
            text: 'Your order shipped.',
            ...(credential === null ? {} : { credential }),
          },
          next: null,
        },
      ],
    },
    trigger: { body: {} },
  });

const options = {
  validation: { secrets: true },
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
    expect(result.events[0]).toMatchObject({
      sent: [
        {
          method: 'POST',
          url: 'https://mock-world.simulated/email',
          headers: { authorization: 'Bearer [secret RESEND_KEY]' },
          body: {
            from: 'relay@simulated.invalid',
            to: 'ana@example.com',
            subject: 'Hello there',
            text: 'Your order shipped.',
          },
        },
      ],
    });
    // The provider would get the step's key, the same on every attempt.
    expect(JSON.stringify(result.events[0])).toMatch(/"idempotencyKey":"[^"]+:1"/);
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

  it('REQ-626, REQ-627: a step with no credential simulates with no key, as for an SMTP server with no login', async () => {
    const result = await simulateRequest(catalogs.pack, request('ana@example.com', null), options);
    if (!result.ok) throw new Error(result.refusal.message);
    expect(result.events[0]).toMatchObject({ status: 'succeeded', sent: [{ headers: {} }] });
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

  it('REQ-463: the simulator records each file it would fetch and the html, and fetches nothing', async () => {
    const base = request('ana@example.com');
    const node = base.definition.nodes[0];
    if (node === undefined) throw new Error('no node');
    const rich = SimulateRequest.parse({
      ...base,
      definition: {
        ...base.definition,
        nodes: [
          {
            ...node,
            params: {
              ...node.params,
              html: '<p>Hi {{trigger.body.name}}</p>',
              attachments: { 'invoice.pdf': 'https://files.example.com/inv/1.pdf' },
            },
          },
        ],
      },
      trigger: { body: { name: '<b>Ana</b>' } },
    });
    const result = await simulateRequest(catalogs.pack, rich, options);
    if (!result.ok) throw new Error(result.refusal.message);
    expect(result.events[0]).toMatchObject({
      status: 'succeeded',
      output: { attachments: [{ filename: 'invoice.pdf', bytes: 0 }] },
      sent: [
        { method: 'GET', url: 'https://files.example.com/inv/1.pdf', headers: {} },
        {
          method: 'POST',
          url: 'https://mock-world.simulated/email',
          body: {
            html: '<p>Hi &lt;b&gt;Ana&lt;/b&gt;</p>',
            attachments: [{ filename: 'invoice.pdf', bytes: 0 }],
          },
        },
      ],
    });
  });
});
