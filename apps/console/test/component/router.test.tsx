// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { json } from '../support/fake-api.js';
import { runOf } from '../support/fixtures.js';
import { renderConsole } from '../support/render.js';

describe('console router', () => {
  it('REQ-243: an address past a page is not found on the first render, naming the address', () => {
    renderConsole({ hash: '#/approvals/x' });
    expect(screen.getByRole('heading', { level: 1, name: 'Page not found' })).toBeInTheDocument();
    expect(screen.getByRole('main')).toHaveTextContent('Nothing lives at #/approvals/x.');
  });

  it('REQ-241: the not-found page is framed like the app preview, with one way back', () => {
    renderConsole({ hash: '#/nope' });
    const frame = screen.getByRole('region', { name: 'Nothing at this address' });
    expect(frame.querySelector('svg[data-empty-art]')).toHaveAttribute('aria-hidden', 'true');
    expect(within(frame).getByRole('heading', { level: 1 })).toHaveTextContent('Page not found');
    expect(within(frame).getByRole('link', { name: 'Go to workflows' })).toHaveAttribute(
      'href',
      '#/workflows',
    );
  });

  it('REQ-243: a link click opens the page and the back button returns', async () => {
    const user = userEvent.setup();
    renderConsole({
      hash: '#/workflows',
      routes: {
        'GET /workflows': () => json(200, []),
        'GET /runs': () => json(200, []),
      },
    });
    await user.click(screen.getByRole('link', { name: 'Runs' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Runs' })).toBeInTheDocument();
    expect(window.location.hash).toBe('#/runs');
    window.history.back();
    expect(await screen.findByRole('heading', { level: 1, name: 'Workflows' })).toBeInTheDocument();
  });

  it('REQ-243: a new page opens at the top and back returns to where the last one was left', async () => {
    const user = userEvent.setup();
    const scrollTo = vi.spyOn(window, 'scrollTo');
    renderConsole({
      hash: '#/workflows',
      routes: { 'GET /workflows': () => json(200, []), 'GET /runs': () => json(200, []) },
    });
    // The first load settles (and scrolls to the top) before the reader scrolls down.
    await waitFor(() => {
      expect(scrollTo).toHaveBeenCalled();
    });
    Object.assign(window, { scrollY: 600 });
    document.dispatchEvent(new Event('scroll'));
    await user.click(screen.getByRole('link', { name: 'Runs' }));
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    await waitFor(() => {
      expect(scrollTo).toHaveBeenLastCalledWith(expect.objectContaining({ top: 0 }));
    });
    window.history.back();
    await screen.findByRole('heading', { level: 1, name: 'Workflows' });
    await waitFor(() => {
      expect(scrollTo).toHaveBeenLastCalledWith(expect.objectContaining({ top: 600 }));
    });
    Object.assign(window, { scrollY: 0 });
  });

  it('REQ-243: the runs filter comes from the typed search param and follows it', async () => {
    renderConsole({
      hash: '#/runs?workflowId=123',
      routes: {
        'GET /runs?workflowId=123': () => json(200, [runOf('123')]),
        'GET /runs?workflowId=wf_b': () => json(200, []),
      },
    });
    expect(screen.getByRole('heading', { level: 1, name: 'Runs of 123' })).toBeInTheDocument();
    window.location.hash = '#/runs?workflowId=wf_b';
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Runs of wf_b' }),
    ).toBeInTheDocument();
    window.location.hash = '#/runs?workflowId=';
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^Runs$/);
    });
  });
});
