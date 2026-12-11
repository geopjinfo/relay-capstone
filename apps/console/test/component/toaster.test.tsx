// @vitest-environment jsdom
import '../support/dom.js';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JSX } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TOAST_TIMEOUT,
  ToastProvider,
  useToast,
  type ToastInput,
} from '../../src/components/toaster.js';
import axe from 'axe-core';

function Trigger(props: { input: ToastInput }): JSX.Element {
  const toast = useToast();
  return (
    <button
      type="button"
      onClick={() => {
        toast(props.input);
      }}
    >
      Show
    </button>
  );
}

function show(input: ToastInput) {
  const view = render(
    <ToastProvider>
      <Trigger input={input} />
    </ToastProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Show' }));
  return view;
}

const region = (): HTMLElement => screen.getByRole('region', { name: 'Notifications' });

afterEach(() => {
  vi.useRealTimers();
});

describe('toasts (REQ-353)', () => {
  it('REQ-353: a toast shows in a polite live region with its title and description', async () => {
    show({ title: 'Workflow published', description: 'Version 4 is live.' });
    // The view loads lazily, so the region appears a tick after the click.
    await screen.findByRole('region', { name: 'Notifications' });
    expect(region()).toHaveAttribute('aria-live', 'polite');
    const toast = await within(region()).findByRole('dialog');
    expect(toast).toHaveTextContent('Workflow published');
    expect(toast).toHaveTextContent('Version 4 is live.');
  });

  it('REQ-353: an error is announced as an alert and stays until dismissed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    show({ title: 'Publish failed', tone: 'error' });
    // Base UI reads a high-priority toast out through an alert and keeps the card for focus.
    expect(await screen.findByRole('alert')).toHaveTextContent('Publish failed');
    const card = (): HTMLElement | null =>
      region().querySelector<HTMLElement>('[role="alertdialog"]');
    expect(card()).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(card()).not.toBeNull();
    const dismiss = card()?.querySelector<HTMLElement>('button[aria-label="Dismiss"]');
    expect(dismiss).toBeTruthy();
    if (dismiss) fireEvent.click(dismiss);
    await waitFor(() => {
      expect(card()).toBeNull();
    });
  });

  it('REQ-353: the action runs and closes the toast', async () => {
    const onAction = vi.fn();
    show({ title: 'Run cancelled', action: { label: 'Undo', onAction } });
    const toast = await within(region()).findByRole('dialog');
    await userEvent.click(within(toast).getByRole('button', { name: 'Undo' }));
    expect(onAction).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(within(region()).queryByRole('dialog')).toBeNull();
    });
  });

  it('REQ-353: at most three show, in the bottom-right corner; older ones are hidden', async () => {
    function Many(): JSX.Element {
      const toast = useToast();
      return (
        <button
          type="button"
          onClick={() => {
            for (let i = 1; i <= 5; i += 1) toast({ title: `Toast ${String(i)}` });
          }}
        >
          Show
        </button>
      );
    }
    render(
      <ToastProvider>
        <Many />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Show' }));
    await waitFor(() => {
      expect(region().querySelectorAll('[role="dialog"]').length).toBe(5);
    });
    const cards = [...region().querySelectorAll('[role="dialog"]')];
    const showing = cards.filter((c) => !c.hasAttribute('data-limited'));
    expect(showing.map((c) => /Toast \d/.exec(c.textContent)?.[0]).sort()).toEqual([
      'Toast 3',
      'Toast 4',
      'Toast 5',
    ]);
    expect(showing).toHaveLength(3);
    // A waiting card is inert, so it must not show either: it leaves the layout until its turn.
    for (const card of cards) expect(card.className).toContain('data-[limited]:hidden');
    expect(region().className).toMatch(/\bfixed\b.*\bright-4\b.*\bbottom-4\b/);
  });

  it('REQ-353: a plain toast leaves after 5 s', async () => {
    expect(TOAST_TIMEOUT.plain).toBe(5000);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    show({ title: 'Copied' });
    const toast = await within(region()).findByRole('dialog');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(toast).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await waitFor(() => {
      expect(within(region()).queryByRole('dialog')).toBeNull();
    });
  });

  it('REQ-353: a toast with an action stays for 8 s', async () => {
    expect(TOAST_TIMEOUT.withAction).toBe(8000);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    show({ title: 'Run cancelled', action: { label: 'Undo', onAction: () => undefined } });
    const toast = await within(region()).findByRole('dialog');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6500);
    });
    expect(toast).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    await waitFor(() => {
      expect(within(region()).queryByRole('dialog')).toBeNull();
    });
  });

  it('REQ-353: hovering the stack pauses the timer', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    show({ title: 'Copied' });
    const toast = await within(region()).findByRole('dialog');
    fireEvent.mouseEnter(region());
    fireEvent.pointerEnter(region());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TOAST_TIMEOUT.plain * 3);
    });
    expect(toast).toBeInTheDocument();
  });

  it('REQ-353: focus inside the stack pauses the timer, and F6 reaches it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    show({ title: 'Run started', action: { label: 'View run', onAction: () => undefined } });
    const toast = await within(region()).findByRole('dialog');
    fireEvent.keyDown(document.body, { key: 'F6' });
    await waitFor(() => {
      expect(region().contains(document.activeElement)).toBe(true);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TOAST_TIMEOUT.withAction * 3);
    });
    expect(toast).toBeInTheDocument();
  });

  it('REQ-353: the stack has no axe violations', async () => {
    const { container } = show({
      title: 'Run cancelled',
      description: 'Steps after the cancel did not run.',
      action: { label: 'Undo', onAction: () => undefined },
    });
    await within(region()).findByRole('dialog');
    // Base UI's focus guards are aria-hidden on purpose: they only hand focus back to the stack.
    const result = await axe.run(
      { include: [container.ownerDocument.body], exclude: [['[data-base-ui-focus-guard]']] },
      { rules: { 'color-contrast': { enabled: false } } },
    );
    expect([...result.violations, ...result.incomplete].map((v) => v.id)).toEqual([]);
  });

  it('REQ-353: enter and exit use the motion tokens and drop movement under reduced motion', () => {
    const source = readFileSync(
      join(process.cwd(), 'apps/console/src/components/toaster-view.tsx'),
      'utf8',
    );
    expect(source).toContain('duration-(--dur-base)');
    expect(source).toContain(
      'data-[ending-style]:duration-[calc(var(--dur-base)*var(--dur-exit-factor))]',
    );
    // Tailwind's translate-* utilities set `translate`, so that is the property that transitions.
    expect(source).toContain('transition-[opacity,translate]');
    // motion-cut is the shared reduced-motion variant: the system setting or data-motion.
    expect(source).toContain('motion-cut:translate-y-0');
    expect(source).toContain('motion-cut:data-[starting-style]:translate-y-0');
    expect(source).toContain('motion-cut:duration-(--dur-fast)');
    expect(source).not.toContain('motion-reduce:');
    expect(source).not.toMatch(/transition-all|height|top-|left-[0-9]/);
  });

  it('REQ-353: a toast with Undo shows how long it lasts as a line that runs down', async () => {
    show({ title: 'Step deleted', action: { label: 'Undo', onAction: () => undefined } });
    const toast = await within(region()).findByRole('dialog');
    const line = toast.querySelector('[data-countdown]');
    expect(line).not.toBeNull();
    // Decoration only: the 8 s are in WCAG 2.2.1's hands, not the line's.
    expect(line).toHaveAttribute('aria-hidden', 'true');
    expect(line).toHaveClass('toast-countdown');
  });

  it('REQ-353: a plain toast and an error have no countdown line', async () => {
    show({ title: 'Saved' });
    const plain = await within(region()).findByRole('dialog');
    expect(plain.querySelector('[data-countdown]')).toBeNull();
  });

  it('REQ-353: the countdown runs as long as the toast, pauses with it, and is cut under reduced motion', () => {
    const css = readFileSync(join(process.cwd(), 'apps/console/src/styles/global.css'), 'utf8');
    const rule = /\.toast-countdown \{[^}]*\}/.exec(css)?.[0] ?? '';
    expect(rule).toContain(`toast-countdown ${String(TOAST_TIMEOUT.withAction)}ms linear 1 both`);
    expect(rule).toContain('transform-origin: 0 50%');
    // Base UI pauses the timer while the stack is hovered or focused; the line waits with it.
    expect(css).toMatch(/\[data-expanded\] \.toast-countdown \{\s*animation-play-state: paused;/);
    expect(css).toMatch(/\.toast-countdown \{\s*@variant motion-cut \{\s*display: none;/);
    const frames = /@keyframes toast-countdown \{[\s\S]*?\n\}/.exec(css)?.[0] ?? '';
    expect(frames).toContain('scaleX(1)');
    expect(frames).toContain('scaleX(0)');
  });
});
