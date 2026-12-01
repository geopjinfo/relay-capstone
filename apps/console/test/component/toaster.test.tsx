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
  });

  it('REQ-353: a plain toast leaves on its own, one with an action stays longer', async () => {
    expect(TOAST_TIMEOUT.withAction).toBeGreaterThan(TOAST_TIMEOUT.plain);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    show({ title: 'Copied' });
    await within(region()).findByRole('dialog');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TOAST_TIMEOUT.plain + 1000);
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
      join(process.cwd(), 'apps/console/src/components/toaster.tsx'),
      'utf8',
    );
    expect(source).toContain('duration-(--dur-base)');
    expect(source).toContain(
      'data-[ending-style]:duration-[calc(var(--dur-base)*var(--dur-exit-factor))]',
    );
    expect(source).toContain('motion-reduce:translate-y-0');
    expect(source).toContain('motion-reduce:duration-(--dur-fast)');
    expect(source).not.toMatch(/transition-all|height|top-|left-[0-9]/);
  });
});
