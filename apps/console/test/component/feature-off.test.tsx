// @vitest-environment jsdom
import '../support/dom.js';
import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { renderSignedIn } from '../support/render.js';

// The default flags in renderSignedIn are production with every flag off.
describe('REQ-241: an off feature teaches instead of going blank (D-2350)', () => {
  it.each([
    [
      '#/templates',
      'Templates',
      'Templates are off. They need the production profile with RELAY_TEMPLATES on.',
    ],
    [
      '#/ai/addons',
      'AI add-ons',
      'The AI add-ons are off. They need the production profile with RELAY_BYOK on.',
    ],
  ])(
    'REQ-241: %s says what the feature does, how to turn it on, and links Features',
    async (hash, name, how) => {
      const { calls } = renderSignedIn({ hash });
      const off = await screen.findByRole('region', { name: `${name}: off` });
      expect(within(off).getByText(how)).toBeInTheDocument();
      // The app preview's empty drawing, decorative: hidden from assistive tech.
      expect(off.querySelector('svg[data-empty-art]')).toHaveAttribute('aria-hidden', 'true');
      expect(within(off).getByRole('link', { name: 'See every feature' })).toHaveAttribute(
        'href',
        '#/settings/admin/features',
      );
      expect(
        within(screen.getByRole('navigation', { name: 'Main' })).getByRole('link', {
          name: `${name}, Off`,
        }),
      ).toHaveAttribute('aria-current', 'page');
      // The off page asks the api for nothing of its own.
      expect(
        calls
          .map((c) => c.path)
          .filter((p) => p.startsWith('/templates') || p.startsWith('/addons')),
      ).toEqual([]);
      expect(await axeViolations(document.body)).toEqual([]);
    },
  );
});
