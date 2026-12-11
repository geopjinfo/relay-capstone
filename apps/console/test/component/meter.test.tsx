// @vitest-environment jsdom
import '../support/dom.js';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Meter } from '../../src/components/meter.js';

describe('Meter (REQ-795, D-2606)', () => {
  it('REQ-795: a meter is exposed by role with its name and width classes', () => {
    render(<Meter label="Runs used" value={3} max={10} className="w-full" />);
    const meter = screen.getByRole('meter', { name: 'Runs used' });
    expect(meter).toHaveClass('h-1.5', 'w-full');
  });

  it('REQ-795: the md size is taller and a ref reaches the element', () => {
    let node: HTMLMeterElement | null = null;
    render(
      <Meter
        label="Used"
        value={1}
        max={2}
        size="md"
        ref={(el) => {
          node = el;
        }}
      />,
    );
    expect(screen.getByRole('meter')).toHaveClass('h-2');
    expect(node).toBe(screen.getByRole('meter'));
  });

  it('REQ-795: a usage meter clamps its value and warns at 80%', () => {
    render(<Meter label="Spend" value={15} max={10} />);
    const meter = screen.getByRole('meter');
    expect(meter).toHaveAttribute('value', '10');
    expect(meter).toHaveAttribute('high', '8');
    expect(meter).toHaveAttribute('optimum', '0');
  });

  it('REQ-795: a remaining meter sets low at a quarter and optimum at the top', () => {
    render(<Meter kind="remaining" label="Left" value={-4} max={100} />);
    const meter = screen.getByRole('meter');
    expect(meter).toHaveAttribute('value', '0');
    expect(meter).toHaveAttribute('low', '25');
    expect(meter).toHaveAttribute('optimum', '100');
    expect(meter).not.toHaveAttribute('high');
  });

  it('REQ-795: thresholds are measured across the range from min', () => {
    render(
      <>
        <Meter label="Used" min={50} value={90} max={100} />
        <Meter kind="remaining" label="Left" min={50} value={55} max={100} />
      </>,
    );
    expect(screen.getByRole('meter', { name: 'Used' })).toHaveAttribute('high', '90');
    expect(screen.getByRole('meter', { name: 'Used' })).toHaveAttribute('optimum', '50');
    expect(screen.getByRole('meter', { name: 'Left' })).toHaveAttribute('low', '62.5');
  });
});
