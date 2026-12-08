// @vitest-environment jsdom
import '../support/dom.js';
import { render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installErrorReporting } from '../../src/app/error-reporting.js';
import { installGlobalErrorLogging } from '../../src/app/global-errors.js';
import { PageErrorBoundary } from '../../src/components/error-boundary.js';
import { SectionBoundary } from '../../src/components/section-boundary.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const undo of cleanups.splice(0)) undo();
  vi.restoreAllMocks();
});

function capture(): { source: unknown; name: unknown }[] {
  const sent: { source: unknown; name: unknown }[] = [];
  cleanups.push(
    installErrorReporting((_input, init) => {
      const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
      if (typeof body === 'object' && body !== null && 'source' in body && 'name' in body) {
        sent.push({ source: body.source, name: body.name });
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    }),
  );
  return sent;
}

class PageBroke extends Error {
  override name = 'PageBroke';
}
class SectionBroke extends Error {
  override name = 'SectionBroke';
}

function Throws({ error }: { error: Error }): never {
  throw error;
}

describe('console errors to Sentry (REQ-474)', () => {
  it('REQ-474: the page boundary, a section boundary and an unhandled rejection each send a report with their source', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const sent = capture();
    render(
      <PageErrorBoundary>
        <Throws error={new PageBroke('x')} />
      </PageErrorBoundary>,
    );
    render(
      <SectionBoundary fallback="Unavailable">
        <Throws error={new SectionBroke('x')} />
      </SectionBoundary>,
    );
    cleanups.push(installGlobalErrorLogging(window));
    const event = new Event('unhandledrejection');
    Object.assign(event, { reason: new TypeError('x') });
    window.dispatchEvent(event);
    expect(sent).toEqual([
      { source: 'page', name: 'PageBroke' },
      { source: 'section', name: 'SectionBroke' },
      { source: 'rejection', name: 'TypeError' },
    ]);
  });
});
