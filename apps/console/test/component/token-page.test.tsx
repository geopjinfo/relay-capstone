// @vitest-environment jsdom
import '../support/dom.js';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { TokenPage, type TokenCheck } from '../../src/routes/token-page.js';

vi.mock('motion/mini', () => ({
  animate: vi.fn(() => ({ finished: Promise.resolve(), cancel: vi.fn(), complete: vi.fn() })),
}));

function deferred(): { promise: Promise<TokenCheck>; resolve: (value: TokenCheck) => void } {
  let resolve: (value: TokenCheck) => void = () => undefined;
  const promise = new Promise<TokenCheck>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function renderPage(check: (token: string, signal: AbortSignal) => Promise<TokenCheck>) {
  const onSubmit = vi.fn();
  render(<TokenPage expired={false} onSubmit={onSubmit} check={check} />);
  return { onSubmit, field: screen.getByLabelText('API token') };
}

describe('token prompt', () => {
  it('REQ-038: a pasted token is checked at once and the answer shows before Continue', async () => {
    const user = userEvent.setup();
    const check = vi.fn(() => Promise.resolve<TokenCheck>('accepted'));
    const { onSubmit, field } = renderPage(check);
    field.focus();
    await user.paste('  relay-demo-token ');
    expect(check).toHaveBeenCalledWith('relay-demo-token', expect.any(AbortSignal));
    expect(await screen.findByText('The api accepts this token.')).toBeInTheDocument();
    expect(field).not.toHaveAttribute('aria-invalid');
    expect(onSubmit).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onSubmit).toHaveBeenCalledWith('relay-demo-token');
  });

  it('REQ-038: a refused paste says so under the field and marks it invalid', async () => {
    const user = userEvent.setup();
    const { field } = renderPage(() => Promise.resolve<TokenCheck>('refused'));
    field.focus();
    await user.paste('wrong');
    expect(
      await screen.findByText('The api refused this token. Check it and paste it again.'),
    ).toBeInTheDocument();
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(field).toHaveAccessibleDescription(/refused this token/);
  });

  it('REQ-038: typing is not checked, and editing after a check clears its answer', async () => {
    const user = userEvent.setup();
    const check = vi.fn(() => Promise.resolve<TokenCheck>('refused'));
    const { field } = renderPage(check);
    await user.type(field, 'typed');
    expect(check).not.toHaveBeenCalled();
    await user.clear(field);
    field.focus();
    await user.paste('wrong');
    await screen.findByText(/refused this token/);
    await user.type(field, 'x');
    expect(screen.queryByText(/refused this token/)).not.toBeInTheDocument();
    expect(field).not.toHaveAttribute('aria-invalid');
  });

  it('REQ-038: an empty paste does not send the next typed key for a check', async () => {
    const user = userEvent.setup();
    const check = vi.fn(() => Promise.resolve<TokenCheck>('accepted'));
    const { field } = renderPage(check);
    field.focus();
    await user.paste('');
    await user.type(field, 'x');
    expect(check).not.toHaveBeenCalled();
  });

  it('REQ-038: an answer for a token that was since edited is dropped', async () => {
    const user = userEvent.setup();
    const late = deferred();
    const { field } = renderPage(() => late.promise);
    field.focus();
    await user.paste('first');
    expect(screen.getByText('Checking the token…')).toBeInTheDocument();
    await user.type(field, '2');
    await act(async () => {
      late.resolve('refused');
      await late.promise;
    });
    expect(screen.queryByText(/refused this token/)).not.toBeInTheDocument();
    expect(field).toHaveValue('first2');
  });

  it("REQ-038: a check that can't reach the api says nothing and Continue still works", async () => {
    const user = userEvent.setup();
    const { onSubmit, field } = renderPage(() => Promise.resolve<TokenCheck>('unknown'));
    field.focus();
    await user.paste('tok');
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByText(/accepts this token|refused this token/)).not.toBeInTheDocument();
    expect(screen.queryByText('Checking the token…')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onSubmit).toHaveBeenCalledWith('tok');
  });
});
