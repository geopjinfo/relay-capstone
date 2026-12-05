// @vitest-environment jsdom
import '../support/dom.js';
import { screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { json } from '../support/fake-api.js';
import { renderSignedIn } from '../support/render.js';

vi.mock('../../src/routes/setup-wizard.js', () =>
  Promise.reject(new Error('chunk setup-wizard failed to load')),
);

it('REQ-431: a setup chunk that fails to load leaves the page and the shell usable', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    renderSignedIn({
      hash: '#/workflows',
      routes: {
        'GET /ops/flags': () =>
          json(200, {
            profile: 'production',
            flags: [
              {
                name: 'RELAY_SETUP_WIZARD',
                value: true,
                source: 'env',
                graded: 'forced_off',
                description: 'Setup',
              },
            ],
          }),
      },
    });
    expect(await screen.findByRole('heading', { name: 'Workflows', level: 1 })).toBeVisible();
    expect(screen.getAllByRole('navigation').length).toBeGreaterThan(0);
    expect(screen.queryByRole('heading', { name: 'Set up your workspace' })).toBeNull();
  } finally {
    error.mockRestore();
  }
});
