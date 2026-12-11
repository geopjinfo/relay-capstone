// @vitest-environment jsdom
import '../support/dom.js';
import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type JSX } from 'react';
import { describe, expect, it } from 'vitest';
import { createApiClient } from '../../src/api/api-fetch.js';
import { ApiProvider } from '../../src/api/api-context.js';
import { createSessionStore } from '../../src/api/session-store.js';
import { createTokenStore } from '../../src/api/token-store.js';
import { createQueryClient } from '../../src/app/query-client.js';
import { SessionsContext } from '../../src/app/shell.js';
import { TestPanel, type SimulationResult } from '../../src/simulator/test-panel.js';
import { fakeFetch, json } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';

const WF = 'wf_support_triage';
const { definition } = workflowFor(WF);

const EVENTS = [
  {
    type: 'step',
    seq: 1,
    node_id: 'classify',
    node_type: 'ai',
    attempt: 1,
    status: 'succeeded',
    input: {},
    output: { category: 'question', priority: 'low', summary: 's' },
    sent: [],
    at_ms: 1,
  },
  { type: 'end', status: 'succeeded', node_id: 'classify', steps_executed: 1, at_ms: 2 },
];

/** The builder's part: it keeps the result, and the panel under it can mount afresh. */
function Builder(): JSX.Element {
  const [result, setResult] = useState<SimulationResult | null>(null);
  const [mount, setMount] = useState(0);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setMount((m) => m + 1);
        }}
      >
        Remount
      </button>
      <TestPanel
        key={mount}
        definition={definition}
        saved={definition}
        workflowId={WF}
        selected={null}
        result={result}
        onResult={setResult}
      />
    </>
  );
}

describe('the simulation panel mounting again (REQ-337)', () => {
  it('REQ-337: the save form stays while the builder still shows the result', async () => {
    window.sessionStorage.removeItem('relay.token');
    const tokens = createTokenStore(window.sessionStorage);
    const fake = fakeFetch({
      'GET /ops/flags': () => json(200, { profile: 'production', flags: [] }),
      'GET /catalog': () => json(200, { nodes: [], triggers: [] }),
      [`GET /workflows/${WF}/samples`]: () => json(200, { samples: [] }),
      'POST /sandbox/simulate': () =>
        new Response(EVENTS.map((e) => `${JSON.stringify(e)}\n`).join(''), {
          status: 200,
          headers: { 'content-type': 'application/x-ndjson' },
        }),
      [`PUT /workflows/${WF}/test-cases/after-remount`]: () =>
        json(200, { name: 'after-remount', case: {}, revision: 1, updated_at: 'x' }),
    });
    const client = createApiClient({ fetch: fake.fetch, tokens });
    render(
      <ApiProvider services={{ client, tokens }}>
        <QueryClientProvider client={createQueryClient()}>
          <SessionsContext value={createSessionStore()}>
            <Builder />
          </SessionsContext>
        </QueryClientProvider>
      </ApiProvider>,
    );
    const user = userEvent.setup();
    const panel = await screen.findByRole('region', { name: 'Simulation' });
    await user.click(await within(panel).findByRole('button', { name: 'Run with sample' }));
    await within(panel).findByLabelText('Test case name');
    await user.click(screen.getByRole('button', { name: 'Remount' }));
    const again = screen.getByRole('region', { name: 'Simulation' });
    await within(again).findByRole('toolbar', { name: 'Playback' });
    await user.type(await within(again).findByLabelText('Test case name'), 'after-remount');
    await user.click(within(again).getByRole('button', { name: 'Save as a test case' }));
    await within(again).findByRole('link', { name: 'Open the Tests page' });
    const saved = fake.calls.find((c) => c.method === 'PUT');
    expect(JSON.parse(saved?.body ?? 'null')).toMatchObject({
      case: { expect: { status: 'succeeded', path: ['classify'] } },
    });
  });
});
