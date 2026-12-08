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
const options = {
  validation: {},
  stepCeiling: DEFAULT_STEP_CEILING,
  code: { extension, runner: unused, runCreatedAtMs: 0 },
};

const request = (fixtures: Record<string, unknown>, onFailure?: 'continue') =>
  SimulateRequest.parse({
    definition: {
      id: 'wf_sim_call',
      name: 'sim call',
      trigger: { type: 'manual' },
      entry: 'provision',
      limits: { max_steps: 5 },
      nodes: [
        {
          id: 'provision',
          type: 'call_workflow',
          params: {
            workflow_id: 'wf_provision',
            input: { email: '{{trigger.body.email}}' },
            timeout_seconds: 600,
            ...(onFailure === undefined ? {} : { on_failure: onFailure }),
          },
          next: 'tell',
        },
        {
          id: 'tell',
          type: 'notify',
          params: {
            channel: 'chat',
            to: '#it',
            message: '{{nodes.provision.output.status}}',
          },
          next: null,
        },
      ],
    },
    trigger: { body: { email: 'ada@example.com' } },
    ...fixtures,
  });

const trail = (events: readonly { type: string; node_id?: string; status?: string }[]) =>
  events.map((e) => (e.type === 'step' ? `${e.node_id ?? ''}:${e.status ?? ''}` : e.type));

describe('call_workflow in the simulator (REQ-285)', () => {
  it('REQ-285: a call parks, then resumes with the fixture child output', async () => {
    const result = await simulateRequest(
      catalogs.pack,
      request({
        children: { provision: { status: 'succeeded', output: { account: 'ada' } } },
      }),
      options,
    );
    if (!result.ok) throw new Error(result.refusal.message);
    expect(trail(result.events)).toEqual([
      'provision:waiting',
      'provision:succeeded',
      'tell:succeeded',
      'end',
    ]);
    expect(result.events[0]).toMatchObject({ input: { input: { email: 'ada@example.com' } } });
    expect(result.events[1]).toMatchObject({
      output: {
        run_id: 'sim_child_1',
        status: 'succeeded',
        output: { account: 'ada' },
        error: null,
      },
    });
  });

  it('REQ-285: a succeeded child carries no error, as the router sends none', async () => {
    const result = await simulateRequest(
      catalogs.pack,
      request({
        children: {
          provision: { status: 'succeeded', error: { code: 'stray', message: 'ignored' } },
        },
      }),
      options,
    );
    if (!result.ok) throw new Error(result.refusal.message);
    expect(result.events[1]).toMatchObject({ output: { status: 'succeeded', error: null } });
  });

  it('REQ-285: with no fixture the child succeeds with an empty output', async () => {
    const result = await simulateRequest(catalogs.pack, request({}), options);
    if (!result.ok) throw new Error(result.refusal.message);
    expect(result.events[1]).toMatchObject({ output: { status: 'succeeded', output: {} } });
    expect(result.events.at(-1)).toMatchObject({ type: 'end', status: 'succeeded' });
  });

  it('REQ-285: a failed child fails the step, or continues with its status when the node says so', async () => {
    const fixture = {
      children: {
        provision: { status: 'failed', error: { code: 'upstream_5xx', message: 'down' } },
      },
    };
    const failed = await simulateRequest(catalogs.pack, request(fixture), options);
    if (!failed.ok) throw new Error(failed.refusal.message);
    expect(failed.events.at(-1)).toMatchObject({
      type: 'end',
      status: 'failed',
      node_id: 'provision',
      error: { code: 'child_run_failed' },
    });

    const continued = await simulateRequest(catalogs.pack, request(fixture, 'continue'), options);
    if (!continued.ok) throw new Error(continued.refusal.message);
    expect(continued.events[1]).toMatchObject({
      output: {
        status: 'failed',
        output: null,
        error: { code: 'upstream_5xx', message: 'down' },
      },
    });
    expect(continued.events.at(-1)).toMatchObject({ type: 'end', status: 'succeeded' });
  });

  it('REQ-285: a refused child has no run id and fails the step with child_run_refused', async () => {
    const result = await simulateRequest(
      catalogs.pack,
      request({ children: { provision: { status: 'refused' } } }, 'continue'),
      options,
    );
    if (!result.ok) throw new Error(result.refusal.message);
    expect(result.events[1]).toMatchObject({
      output: { run_id: null, status: 'refused', error: { code: 'child_refused' } },
    });
    const failed = await simulateRequest(
      catalogs.pack,
      request({ children: { provision: { status: 'refused' } } }),
      options,
    );
    if (!failed.ok) throw new Error(failed.refusal.message);
    expect(failed.events.at(-1)).toMatchObject({ error: { code: 'child_run_refused' } });
  });

  it('REQ-285: a timeout fails the step after the wait, whatever on_failure says', async () => {
    const result = await simulateRequest(
      catalogs.pack,
      request({ children: { provision: 'timeout' } }, 'continue'),
      options,
    );
    if (!result.ok) throw new Error(result.refusal.message);
    expect(result.events.at(-2)).toMatchObject({
      node_id: 'provision',
      status: 'failed',
      error: { code: 'child_run_timed_out' },
      at_ms: 600_000,
    });
  });

  it('REQ-285: a fixture output must be a JSON object and the status one of the four ends', () => {
    expect(() =>
      request({ children: { provision: { status: 'succeeded', output: 'x' } } }),
    ).toThrow();
    expect(() => request({ children: { provision: { status: 'running' } } })).toThrow();
  });
});
