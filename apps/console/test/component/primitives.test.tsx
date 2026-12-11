// @vitest-environment jsdom
import '../support/dom.js';
import { CSPProvider } from '@base-ui/react/csp-provider';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { RUN_STATUSES, STEP_STATUSES, WORKFLOW_STATUSES } from '@relay/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../src/api/api-fetch.js';
import { Duration } from '../../src/components/duration.js';
import { EmptyState } from '../../src/components/empty-state.js';
import { ErrorBanner } from '../../src/components/error-banner.js';
import { IdCell, middleTruncate } from '../../src/components/id-cell.js';
import { formatRelative, RelativeTime } from '../../src/components/relative-time.js';
import { Skeleton } from '../../src/components/skeleton.js';
import { StatusChip } from '../../src/components/status-chip.js';
import { axeViolations } from '../support/axe.js';

const LONG_ID = 'run_01JDXQ8Z4V6E7T2K9M3N5P8R1S';

/** As the app renders: under Base UI's CSP provider with style elements off. */
function renderUi(ui: ReactNode) {
  return render(<CSPProvider disableStyleElements>{ui}</CSPProvider>);
}

function stubClipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
}

afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'clipboard');
});

describe('StatusChip', () => {
  it.each([...new Set([...RUN_STATUSES, ...STEP_STATUSES, ...WORKFLOW_STATUSES])])(
    'REQ-242: %s reads as its text, with a hidden icon and its colour key',
    (status) => {
      const { container } = renderUi(<StatusChip status={status} />);
      const chip = container.querySelector('.status-badge');
      expect(chip).toHaveTextContent(new RegExp(`^${status}$`));
      expect(chip).toHaveAttribute('data-status', status);
      const icons = chip?.querySelectorAll('svg') ?? [];
      expect(icons.length).toBeGreaterThan(0);
      for (const icon of icons) expect(icon).toHaveAttribute('aria-hidden', 'true');
    },
  );

  it('REQ-242: a running status turns only when motion is allowed, with a still icon otherwise', () => {
    const { container } = renderUi(<StatusChip status="running" />);
    const [turning, still] = container.querySelectorAll('svg');
    expect(turning?.getAttribute('class')).toMatch(/animate-/);
    expect(turning?.getAttribute('class')).toMatch(/motion-cut:hidden/);
    expect(still?.getAttribute('class')).toMatch(/motion-cut:inline/);
  });

  it('REQ-242: an unknown status still shows its text', () => {
    const { container } = renderUi(<StatusChip status="paused" />);
    expect(container.querySelector('.status-badge')).toHaveTextContent('paused');
  });
});

describe('IdCell', () => {
  it('REQ-242: shortens in the middle, keeping the prefix and the end', () => {
    expect(middleTruncate(LONG_ID)).toBe('run_01JD…5P8R1S');
    expect(middleTruncate('wf_expense')).toBe('wf_expense');
    expect(middleTruncate('a'.repeat(16))).toBe('a'.repeat(16));
    expect(middleTruncate('a'.repeat(17))).toBe(`${'a'.repeat(8)}…${'a'.repeat(6)}`);
  });

  it('REQ-242: a long id links by its whole id, shows it short, and says it whole', () => {
    renderUi(<IdCell id={LONG_ID} href={`#/runs/${LONG_ID}`} />);
    const link = screen.getByRole('link', { name: LONG_ID });
    expect(link).toHaveAttribute('href', `#/runs/${LONG_ID}`);
    expect(within(link).getByText('run_01JD…5P8R1S')).toHaveAttribute('aria-hidden', 'true');
  });

  it('REQ-242: a short id shows whole, with nothing hidden', () => {
    renderUi(<IdCell id="wf_expense_approval" />);
    expect(screen.getByText('wf_expense_approval')).not.toHaveAttribute('aria-hidden');
  });

  it('REQ-242, REQ-083: the tooltip shows the whole id and adds no style element', async () => {
    const user = userEvent.setup();
    const before = document.querySelectorAll('style').length;
    renderUi(<IdCell id={LONG_ID} href="#/runs" />);
    await user.hover(screen.getByRole('link', { name: LONG_ID }));
    const tip = await screen.findByText(LONG_ID, { selector: '[data-open]' });
    expect(tip).toBeVisible();
    expect(document.querySelectorAll('style').length).toBe(before);
  });

  it('REQ-242: copy puts the whole id on the clipboard and says so', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(() => Promise.resolve());
    stubClipboard(writeText);
    renderUi(<IdCell id={LONG_ID} />);
    await user.click(screen.getByRole('button', { name: `Copy ${LONG_ID}` }));
    expect(writeText).toHaveBeenCalledWith(LONG_ID);
    const live = (await screen.findByText('Copied')).closest('[aria-live="polite"]');
    expect(live).not.toBeNull();
    // Not a status role, so a table of ids leaves the page's one loading status alone.
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('REQ-242: a second copy is announced again as a new message', async () => {
    const user = userEvent.setup();
    stubClipboard(() => Promise.resolve());
    renderUi(<IdCell id={LONG_ID} />);
    const button = screen.getByRole('button', { name: `Copy ${LONG_ID}` });
    await user.click(button);
    const first = await screen.findByText('Copied');
    await user.click(button);
    await waitFor(() => {
      expect(screen.getByText('Copied')).not.toBe(first);
    });
  });

  it('REQ-242: an unlinked id can be focused to show its tooltip', async () => {
    const user = userEvent.setup();
    stubClipboard(() => Promise.resolve());
    renderUi(<IdCell id={LONG_ID} />);
    await user.tab();
    expect(await screen.findByText(LONG_ID, { selector: '[data-open]' })).toBeVisible();
  });

  it("REQ-242: a refused or missing clipboard says it couldn't copy", async () => {
    const user = userEvent.setup();
    stubClipboard(() => Promise.reject(new Error('denied')));
    const { unmount } = renderUi(<IdCell id={LONG_ID} />);
    await user.click(screen.getByRole('button', { name: `Copy ${LONG_ID}` }));
    expect(await screen.findByText("Couldn't copy")).toBeInTheDocument();
    unmount();
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    renderUi(<IdCell id={LONG_ID} />);
    await user.click(screen.getByRole('button', { name: `Copy ${LONG_ID}` }));
    expect(await screen.findByText("Couldn't copy")).toBeInTheDocument();
  });

  it('REQ-242: the message clears after two seconds', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime.bind(vi) });
      stubClipboard(() => Promise.resolve());
      renderUi(<IdCell id={LONG_ID} />);
      await user.click(screen.getByRole('button', { name: `Copy ${LONG_ID}` }));
      expect(await screen.findByText('Copied')).toBeInTheDocument();
      vi.advanceTimersByTime(2_000);
      await waitFor(() => {
        expect(screen.queryByText('Copied')).not.toBeInTheDocument();
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('RelativeTime', () => {
  const NOW = Date.parse('2026-11-30T12:00:00.000Z');
  const at = (seconds: number) => new Date(NOW + seconds * 1000);

  it('REQ-242: uses the largest unit that fits, past and future', () => {
    const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' });
    expect(formatRelative(at(-5), NOW)).toBe(rtf.format(0, 'second'));
    expect(formatRelative(at(-45), NOW)).toBe(rtf.format(-45, 'second'));
    expect(formatRelative(at(-150), NOW)).toBe(rtf.format(-2, 'minute'));
    expect(formatRelative(at(-7_200), NOW)).toBe(rtf.format(-2, 'hour'));
    expect(formatRelative(at(3 * 86_400), NOW)).toBe(rtf.format(3, 'day'));
    expect(formatRelative(at(-400 * 86_400), NOW)).toBe(rtf.format(-1, 'year'));
    expect(formatRelative(at(-60), Number.NaN)).not.toBe('');
    expect(formatRelative(new Date('soon'), NOW)).toBe('');
  });

  it('REQ-242, REQ-081: keeps the exact time in dateTime, the title and for screen readers', () => {
    const value = '2026-11-30T11:55:00.000Z';
    renderUi(<RelativeTime value={value} now={NOW} />);
    const time = screen.getByText((_, el) => el?.tagName === 'TIME');
    expect(time).toHaveAttribute('datetime', value);
    expect(time.getAttribute('title')).toContain(`(${value})`);
    const absolute = new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'medium',
    }).format(new Date(value));
    expect(time).toHaveTextContent(absolute);
  });

  it('REQ-242: says "not yet" for no time and shows a bad value as sent', () => {
    const { rerender } = renderUi(<RelativeTime value={null} now={NOW} />);
    expect(document.body).toHaveTextContent('not yet');
    rerender(<RelativeTime value="soon" now={NOW} />);
    expect(document.body).toHaveTextContent('soon');
  });
});

describe('Duration, Skeleton, EmptyState and ErrorBanner', () => {
  it('REQ-242: a duration is mono with even digits', () => {
    renderUi(<Duration ms={1_500} />);
    expect(screen.getByText('1.5 s')).toHaveClass('font-mono', 'tabular-nums');
  });

  it('REQ-242, REQ-049: the skeleton is one status announced as loading, its bars hidden', () => {
    const { container } = renderUi(<Skeleton rows={4} />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading...');
    const bars = container.querySelectorAll('[aria-hidden="true"]');
    expect(bars).toHaveLength(4);
  });

  it('REQ-242: an empty state is a region named by its caption, with its action', () => {
    renderUi(
      <EmptyState title="No runs yet" action={<a href="#/workflows">Trigger a workflow</a>}>
        Runs appear here when a trigger fires.
      </EmptyState>,
    );
    const region = screen.getByRole('region', { name: 'No runs yet' });
    expect(region).toHaveTextContent('Runs appear here when a trigger fires.');
    expect(within(region).getByRole('link', { name: 'Trigger a workflow' })).toBeInTheDocument();
  });

  it('REQ-795: a compact empty state has no dot-grid or border class', () => {
    renderUi(<EmptyState compact title="No steps yet." />);
    const region = screen.getByRole('region', { name: 'No steps yet.' });
    expect(region).not.toHaveClass('dot-grid');
    expect(region).not.toHaveClass('border');
    expect(region).toHaveClass('px-3', 'py-4', 'text-center');
  });

  it('REQ-795: a compact empty state keeps the labelled section, children and action', () => {
    renderUi(
      <EmptyState compact title="No keys" action={<a href="#/k">Add a key</a>}>
        Keys appear here.
      </EmptyState>,
    );
    const region = screen.getByRole('region', { name: 'No keys' });
    expect(region.tagName).toBe('SECTION');
    expect(region).toHaveTextContent('Keys appear here.');
    expect(within(region).getByRole('link', { name: 'Add a key' })).toBeInTheDocument();
  });

  it('REQ-795: a compact empty state ignores art', () => {
    renderUi(<EmptyState compact title="No runs" art="Empty runs drawing" />);
    expect(screen.queryByText('Empty runs drawing')).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'No runs' }).querySelector('svg')).toBeNull();
  });

  it('REQ-242: an error can offer to try again', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    const error = new ApiError({
      kind: 'http',
      status: 503,
      code: 'database_unavailable',
      message: 'The database is unavailable',
      requestId: 'req-1',
      retryAfterMs: null,
    });
    renderUi(<ErrorBanner error={error} onRetry={onRetry} />);
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('The database is unavailable');
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('REQ-242: without a retry handler there is no retry button', () => {
    renderUi(<ErrorBanner error={new Error('boom')} />);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('REQ-242, REQ-084: the primitives together have no axe violations', async () => {
    stubClipboard(() => Promise.resolve());
    const { container } = renderUi(
      <main>
        <h1>Primitives</h1>
        <StatusChip status="waiting_approval" />
        <IdCell id={LONG_ID} href="#/runs" />
        <RelativeTime value="2026-11-30T11:55:00.000Z" now={Date.now()} />
        <Duration ms={42} />
        <Skeleton />
        <EmptyState title="Nothing here">Nothing yet.</EmptyState>
        <ErrorBanner error={new Error('x')} onRetry={() => undefined} />
      </main>,
    );
    expect(await axeViolations(container)).toEqual([]);
  });
});
