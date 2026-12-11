// @vitest-environment jsdom
import '../support/dom.js';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import type { DemoAddons } from '@relay/contract';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApiClient } from '../../src/api/api-fetch.js';
import { createProviderKeyStore } from '../../src/api/provider-key-store.js';
import { createTokenStore } from '../../src/api/token-store.js';
import { createQueryClient } from '../../src/app/query-client.js';
import { AddonsPanel } from '../../src/routes/addons/addons-panel.js';
import { axeViolations } from '../support/axe.js';
import { apiError, fakeFetch, json, type Responder } from '../support/fake-api.js';

// REQ-653: the add-ons on the caller's own key. The key stays in this tab's sessionStorage and
// rides each call in one header; the page says so; a server without them shows nothing.
const KEY = ['sk', 'test-0123456789abcdef'].join('-');
const OFFER: DemoAddons = {
  models: ['openai/gpt-4o-mini', 'openrouter/meta-llama/llama-3.1-8b-instruct'],
  compiler: true,
  gateway: true,
  prompt_max: 2_000,
  calls_per_hour: 20,
};
const DRAFT = {
  definition: {
    id: 'wf_nl_0123456789ab',
    name: 'Compiled workflow',
    trigger: { type: 'webhook' },
    entry: 'gate',
    nodes: [{ id: 'gate', type: 'approval', params: { message: 'ok?' }, next: null }],
  },
  explanation: 'Asks before refunding.',
  warnings: [],
};

function renderPanel(
  routes: Record<string, Responder>,
  base: '/demo/addons' | '/addons' = '/demo/addons',
) {
  const fake = fakeFetch({ [`GET ${base}`]: () => json(200, OFFER), ...routes });
  const client = createApiClient({
    fetch: fake.fetch,
    tokens: createTokenStore(window.sessionStorage),
  });
  const keys = createProviderKeyStore(window.sessionStorage);
  const view = render(
    <QueryClientProvider client={createQueryClient()}>
      <AddonsPanel client={client} base={base} keys={keys} />
    </QueryClientProvider>,
  );
  return { ...view, calls: fake.calls };
}

beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
});

describe('AI add-ons panel (REQ-653)', () => {
  it('REQ-653: says where the key goes, keeps it in sessionStorage only, and sends it in one header', async () => {
    const user = userEvent.setup();
    const { calls, container } = renderPanel({
      'POST /demo/addons/chat': () =>
        json(200, {
          answer: 'Hello.',
          provider: 'openai',
          model: 'openai/gpt-4o-mini',
          cost_usd: '0.000100',
          latency_ms: 420,
          prompt_tokens: 3,
          completion_tokens: 2,
        }),
    });
    expect(
      await screen.findByText(/stays in this browser tab only.*never saves it, logs it/s),
    ).toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);
    await user.type(screen.getByLabelText('Your model key'), KEY);
    await user.click(screen.getByRole('button', { name: 'Use this key' }));
    expect(window.sessionStorage.getItem('relay.addons.provider_key')).toBe(KEY);
    expect(window.localStorage.length).toBe(0);
    expect(document.cookie).not.toContain(KEY);
    expect(
      screen.getByText(`A key ending in ${KEY.slice(-4)} is set for this tab.`),
    ).toBeInTheDocument();
    expect(container.innerHTML).not.toContain(KEY);

    await user.type(screen.getByLabelText('Prompt'), 'Say hello');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Hello.')).toBeInTheDocument();
    const sent = calls.find((c) => c.method === 'POST');
    expect(sent?.headers.get('x-relay-provider-key')).toBe(KEY);
    expect(JSON.parse(sent?.body ?? '{}')).toEqual({
      prompt: 'Say hello',
      model: 'openai/gpt-4o-mini',
    });
    // Only the add-on call carries the key.
    expect(calls.filter((c) => c.headers.has('x-relay-provider-key'))).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: 'Forget key' }));
    expect(window.sessionStorage.getItem('relay.addons.provider_key')).toBeNull();
    expect(screen.getByLabelText('Your model key')).toBeInTheDocument();
  });

  it('REQ-653: the key, the compiler and the chat each sit in a titled panel, prompts in bordered fields', async () => {
    const user = userEvent.setup();
    renderPanel({});
    const keyPanel = await screen.findByRole('region', {
      name: 'Try the AI add-ons with your own key',
    });
    expect(within(keyPanel).getByLabelText('Your model key')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Your model key'), KEY);
    await user.click(screen.getByRole('button', { name: 'Use this key' }));
    const compile = screen.getByRole('region', { name: 'Describe a workflow' });
    const chat = screen.getByRole('region', { name: 'Ask through the gateway' });
    for (const panel of [compile, chat]) {
      expect(within(panel).getByRole('heading', { level: 2 })).toBeInTheDocument();
      expect(within(panel).getByRole('textbox')).toHaveClass('rounded-control', 'border');
    }
  });

  it('REQ-653: compiles a draft on the picked model and says it was not saved', async () => {
    window.sessionStorage.setItem('relay.addons.provider_key', KEY);
    const user = userEvent.setup();
    const { calls } = renderPanel({ 'POST /demo/addons/compile': () => json(200, DRAFT) });
    await user.selectOptions(
      await screen.findByLabelText('Model'),
      'openrouter/meta-llama/llama-3.1-8b-instruct',
    );
    await user.type(screen.getByLabelText('What should the workflow do?'), 'Ask before refunds');
    await user.click(screen.getByRole('button', { name: 'Compile a draft' }));
    expect(await screen.findByText('Asks before refunding.')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Compiled draft' })).toHaveTextContent(
      'wf_nl_0123456789ab',
    );
    expect(screen.getByText('This draft was not saved anywhere.')).toBeInTheDocument();
    const sent = calls.find((c) => c.path === '/demo/addons/compile');
    expect(JSON.parse(sent?.body ?? '{}')).toMatchObject({
      model: 'openrouter/meta-llama/llama-3.1-8b-instruct',
    });
  });

  it('REQ-653: explains a used-up hour and a refused key in words', async () => {
    window.sessionStorage.setItem('relay.addons.provider_key', KEY);
    const user = userEvent.setup();
    let status = 429;
    renderPanel({
      'POST /demo/addons/chat': () =>
        status === 429
          ? apiError(429, 'rate_limited', 'limit', { 'retry-after': '60' })
          : apiError(
              502,
              'model_upstream_failed',
              'The model provider refused the key. Check it and try again.',
            ),
    });
    await user.type(await screen.findByLabelText('Prompt'), 'hi');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('used this hour');
    status = 502;
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(
      await screen.findByText('The model provider refused the key. Check it and try again.'),
    ).toBeInTheDocument();
  });

  it('REQ-653: a server without the add-ons, or a viewer, sees nothing', async () => {
    const off = renderPanel({ 'GET /demo/addons': () => apiError(404, 'not_found', 'no') });
    await new Promise((r) => setTimeout(r, 50));
    expect(off.container).toBeEmptyDOMElement();
    off.unmount();
    const viewer = renderPanel(
      { 'GET /addons': () => apiError(403, 'forbidden', 'no') },
      '/addons',
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(viewer.container).toBeEmptyDOMElement();
  });
});
