// @vitest-environment jsdom
import '../support/dom.js';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Badge } from '../../src/components/badge.js';

describe('Badge (REQ-795, D-2607)', () => {
  it('REQ-795: an outline badge carries its tone classes and the 2 px corner', () => {
    render(<Badge tone="warn">Careful</Badge>);
    const badge = screen.getByText('Careful');
    expect(badge).toHaveClass(
      'rounded-control',
      'border',
      'border-warning-solid',
      'text-warning-text',
    );
    expect(badge).toHaveClass('px-1.5', 'text-xs');
  });

  it('REQ-795: a soft badge is filled and has no border', () => {
    render(
      <Badge tone="danger" look="soft">
        Late
      </Badge>,
    );
    const badge = screen.getByText('Late');
    expect(badge).toHaveClass('rounded-control', 'bg-danger-subtle', 'text-danger-text');
    expect(badge).not.toHaveClass('border');
  });

  it('REQ-795: data attributes, title and extra classes are forwarded', () => {
    render(
      <Badge tone="ok" data-state="fine" title="All good" className="font-mono">
        Fine
      </Badge>,
    );
    const badge = screen.getByText('Fine');
    expect(badge).toHaveAttribute('data-state', 'fine');
    expect(badge).toHaveAttribute('title', 'All good');
    expect(badge).toHaveClass('font-mono', 'border-success-solid');
  });

  it('REQ-795: size none drops padding and type size for the caller to set', () => {
    render(
      <Badge tone="neutral" size="none" className="label-caps">
        Caps
      </Badge>,
    );
    expect(screen.getByText('Caps')).not.toHaveClass('text-xs');
    expect(screen.getByText('Caps')).not.toHaveClass('px-1.5');
  });

  it('REQ-795: corner own leaves the radius to the caller', () => {
    render(
      <Badge tone="info" corner="own" className="rounded-full">
        Pill
      </Badge>,
    );
    expect(screen.getByText('Pill')).not.toHaveClass('rounded-control');
    expect(screen.getByText('Pill')).toHaveClass('rounded-full');
  });
});
