// @vitest-environment jsdom
import '../support/dom.js';
import { createRef } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Button, buttonClass, type ButtonVariant } from '../../src/components/button.js';
import { axeViolations } from '../support/axe.js';

const VARIANTS: ButtonVariant[] = ['primary', 'secondary', 'ghost', 'destructive', 'link'];

describe('Button', () => {
  it('REQ-240: is a real button of type "button", so it never submits a form by accident', async () => {
    const onSubmit = vi.fn();
    const onClick = vi.fn();
    render(
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
      >
        <Button onClick={onClick}>Save</Button>
      </form>,
    );
    const button = screen.getByRole('button', { name: 'Save' });
    expect(button).toHaveAttribute('type', 'button');
    await userEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('REQ-240: a submit button stays a submit button when asked', () => {
    render(<Button type="submit">Sign in</Button>);
    expect(screen.getByRole('button', { name: 'Sign in' })).toHaveAttribute('type', 'submit');
  });

  it.each([
    ['primary', 'bg-primary', 'text-on-primary'],
    ['secondary', 'border-border-strong', 'text-fg'],
    ['ghost', 'bg-transparent', 'text-fg'],
    ['destructive', 'bg-danger-solid', 'text-on-solid'],
    ['link', 'underline', 'text-link'],
  ] as const)('REQ-240: the %s variant is drawn with %s and %s', (variant, a, b) => {
    render(<Button variant={variant}>Go</Button>);
    expect(screen.getByRole('button', { name: 'Go' })).toHaveClass(a, b);
  });

  it('REQ-240: primary is the default, and extra classes are kept', () => {
    render(<Button className="mt-7">Go</Button>);
    const button = screen.getByRole('button', { name: 'Go' });
    expect(button).toHaveClass('bg-primary', 'mt-7');
    expect(buttonClass()).toBe(buttonClass('primary'));
  });

  it('REQ-240: a button marked aria-disabled gets the same muted look as a disabled one', () => {
    const muted = buttonClass()
      .split(' ')
      .filter((c) => c.startsWith('disabled:'));
    expect(muted.length).toBeGreaterThan(0);
    render(<Button aria-disabled>Starting…</Button>);
    const button = screen.getByRole('button', { name: 'Starting…' });
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    // The muted classes match only [aria-disabled="true"], so a live button keeps its colours.
    expect(button).toHaveClass(...muted.map((c) => c.replace('disabled:', 'aria-disabled:')));
  });

  it('REQ-240: passes its ref through, so a page can move focus to it', () => {
    const ref = createRef<HTMLButtonElement>();
    render(<Button ref={ref}>Approve</Button>);
    expect(ref.current).toBe(screen.getByRole('button', { name: 'Approve' }));
  });

  it('REQ-240: a disabled button says so to assistive tech and ignores clicks', async () => {
    const onClick = vi.fn();
    render(
      <Button disabled onClick={onClick}>
        Revoke
      </Button>,
    );
    const button = screen.getByRole('button', { name: 'Revoke' });
    expect(button).toBeDisabled();
    await userEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('REQ-084: every variant passes axe for role and name (jsdom loads no CSS; contrast is in styles.test.ts)', async () => {
    const { container } = render(
      <div>
        {VARIANTS.map((variant) => (
          <Button key={variant} variant={variant}>
            {variant}
          </Button>
        ))}
        <a className={buttonClass('primary')} href="#/runs">
          Runs
        </a>
      </div>,
    );
    expect(await axeViolations(container)).toEqual([]);
  });
});
