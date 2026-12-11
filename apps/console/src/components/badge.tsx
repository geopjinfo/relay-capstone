import type { HTMLAttributes, JSX } from 'react';

export type BadgeTone = 'neutral' | 'info' | 'warn' | 'danger' | 'ok';

const OUTLINE: Readonly<Record<BadgeTone, string>> = {
  neutral: 'border-border text-fg-muted',
  info: 'border-primary text-primary',
  warn: 'border-warning-solid text-warning-text',
  danger: 'border-danger-solid text-danger-text',
  ok: 'border-success-solid text-success-text',
};

const SOFT: Readonly<Record<BadgeTone, string>> = {
  neutral: 'bg-subtle text-fg-muted',
  info: 'bg-info-subtle text-info-text',
  warn: 'bg-warning-subtle text-warning-text',
  danger: 'bg-danger-subtle text-danger-text',
  ok: 'bg-success-subtle text-success-text',
};

/**
 * A small tone label (REQ-795, D-2607): the one home of the tone-to-class maps. `tone="none"` leaves
 * the colours to `className`, and `size="none"` leaves padding and type to it (label-caps).
 * Corners are the brand's 2 px. `corner="own"` keeps the builder's existing round pills as they
 * were; squaring them is the builder restyle's call, not this move's (D-2607).
 */
export function Badge(
  props: {
    tone: BadgeTone | 'none';
    look?: 'outline' | 'soft';
    corner?: 'control' | 'own';
    size?: 'xs' | 'none';
  } & HTMLAttributes<HTMLSpanElement>,
): JSX.Element {
  const { tone, look = 'outline', corner = 'control', size = 'xs', className, ...rest } = props;
  const palette = look === 'outline' ? OUTLINE : SOFT;
  const classes = [
    size === 'xs' ? 'px-1.5 text-xs' : '',
    corner === 'control' ? 'rounded-control' : '',
    look === 'outline' ? 'border' : '',
    tone === 'none' ? '' : palette[tone],
    className ?? '',
  ]
    .filter((c) => c !== '')
    .join(' ');
  return <span {...rest} className={classes} />;
}
