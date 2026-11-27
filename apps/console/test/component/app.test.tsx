// @vitest-environment jsdom
import '../support/dom.js';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { createApiClient } from '../../src/api/api-fetch.js';
import { createTokenStore } from '../../src/api/token-store.js';
import { App } from '../../src/app/app.js';
import { createQueryClient } from '../../src/app/query-client.js';
import { axeViolations } from '../support/axe.js';
import { apiError, fakeFetch, type Responder } from '../support/fake-api.js';

function renderApp(routes: Record<string, Responder> = {}) {
  const tokens = createTokenStore(window.sessionStorage);
  const fake = fakeFetch(routes);
  const client = createApiClient({ fetch: fake.fetch, tokens });
  render(<App services={{ client, tokens }} queryClient={createQueryClient()} />);
  return { tokens, client, calls: fake.calls };
}

describe('console shell', () => {
  it('REQ-038: shows the token prompt when no token is held', () => {
    renderApp();
    expect(screen.getByLabelText('API token')).toHaveAttribute('type', 'password');
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
  });

  it('REQ-084: the token prompt has no axe violations', async () => {
    renderApp();
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-084: the token field is a labelled password input that accepts paste', async () => {
    const user = userEvent.setup();
    renderApp();
    const field = screen.getByLabelText('API token');
    expect(field).toHaveAttribute('autocomplete', 'current-password');
    field.focus();
    await user.paste('pasted-token');
    expect(field).toHaveValue('pasted-token');
  });

  it('REQ-038: a submitted token goes to sessionStorage only and opens the console', async () => {
    const user = userEvent.setup();
    renderApp();
    await user.type(screen.getByLabelText('API token'), 'demo-token');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(window.sessionStorage.getItem('relay.token')).toBe('demo-token');
    expect(window.localStorage.length).toBe(0);
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Workflows' })).toBeInTheDocument();
  });

  it('REQ-038: a 401 clears the token and returns to the prompt', async () => {
    window.sessionStorage.setItem('relay.token', 'stale');
    const { client } = renderApp({
      'GET /workflows': () => apiError(401, 'unauthorized', 'bad token'),
    });
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeInTheDocument();
    await expect(client.request('/workflows')).rejects.toThrow('bad token');
    expect(await screen.findByLabelText('API token')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/refused the token/);
    expect(window.sessionStorage.getItem('relay.token')).toBeNull();
  });

  it('REQ-038: losing the token empties the query cache', async () => {
    window.sessionStorage.setItem('relay.token', 't');
    const user = userEvent.setup();
    const queryClient = createQueryClient();
    const tokens = createTokenStore(window.sessionStorage);
    const client = createApiClient({ fetch: fakeFetch({}).fetch, tokens });
    render(<App services={{ client, tokens }} queryClient={queryClient} />);
    queryClient.setQueryData(['workflows'], []);
    await user.click(screen.getByRole('button', { name: 'Forget token' }));
    expect(queryClient.getQueryCache().getAll()).toEqual([]);
  });

  it('REQ-023: hash changes switch the page', async () => {
    window.sessionStorage.setItem('relay.token', 't');
    renderApp();
    window.location.hash = '#/approvals';
    expect(await screen.findByRole('heading', { name: 'Pending approvals' })).toBeInTheDocument();
    window.location.hash = '#/nowhere';
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
  });

  it('REQ-038: forget token returns to the prompt without the refused-token notice', async () => {
    window.sessionStorage.setItem('relay.token', 't');
    const user = userEvent.setup();
    renderApp();
    await user.click(screen.getByRole('button', { name: 'Forget token' }));
    await waitFor(() => {
      expect(screen.getByLabelText('API token')).toBeInTheDocument();
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(window.sessionStorage.getItem('relay.token')).toBeNull();
  });
});
