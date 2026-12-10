// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import type { DemoAddons, FlagsResponse } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { apiError, json } from '../support/fake-api.js';
import { pageHeading, renderConsole, renderSignedIn } from '../support/render.js';

// REQ-653: the shell links #/ai/addons only for a session on a production api with RELAY_BYOK on.

const flags = (profile: FlagsResponse['profile'], value: boolean): Response =>
  json(200, {
    profile,
    flags: [
      {
        name: 'RELAY_BYOK',
        value,
        source: 'env',
        graded: 'forced_off',
        description: 'add-ons',
      },
    ],
  });

const OFFER: DemoAddons = {
  models: ['openai/gpt-4o-mini'],
  compiler: true,
  gateway: true,
  prompt_max: 2000,
  calls_per_hour: 20,
};
const mainNav = () => screen.getByRole('navigation', { name: 'Main' });

describe('REQ-653: AI add-ons nav link', () => {
  it('REQ-653: with the flag on, a session gets the link and the page offers the add-ons', async () => {
    renderSignedIn({
      hash: '#/ai/addons',
      routes: {
        'GET /ops/flags': () => flags('production', true),
        'GET /addons': () => json(200, OFFER),
      },
    });
    await pageHeading('AI add-ons');
    const link = await within(mainNav()).findByRole('link', { name: 'AI add-ons' });
    expect(link).toHaveAttribute('href', '#/ai/addons');
    expect(link).toHaveAttribute('aria-current', 'page');
    expect(
      await screen.findByRole('heading', { name: 'Try the AI add-ons with your own key' }),
    ).toBeInTheDocument();
  });

  it.each([
    ['production with the flag off', () => flags('production', false)],
    ['graded', () => flags('graded', true)],
  ])('REQ-653: %s shows no link', async (_name, response) => {
    const { calls } = renderSignedIn({
      hash: '#/ai/addons',
      routes: {
        'GET /ops/flags': response,
        'GET /addons': () => apiError(404, 'not_found', 'no such route'),
      },
    });
    await pageHeading('AI add-ons');
    await within(mainNav()).findByRole('link', { name: 'Runs' });
    // Let the flags answer land first, so a missing link means "off", not "not read yet".
    await waitFor(() => {
      expect(calls.some((c) => c.path === '/ops/flags')).toBe(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(within(mainNav()).queryByRole('link', { name: 'AI add-ons' })).not.toBeInTheDocument();
  });

  it('REQ-653: a token tab gets no link and the page asks for a session', async () => {
    renderConsole({ hash: '#/ai/addons' });
    expect(
      await screen.findByText(
        "The AI add-ons page needs a signed-in session. A token tab can't open it.",
      ),
    ).toBeInTheDocument();
    expect(within(mainNav()).queryByRole('link', { name: 'AI add-ons' })).not.toBeInTheDocument();
  });
});
