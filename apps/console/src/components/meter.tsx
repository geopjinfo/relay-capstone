import type { JSX, Ref } from 'react';

/**
 * A native `<meter>` (REQ-795, D-2606): it keeps the element's semantics and the colours in
 * global.css, and needs no inline style. `usage` warns as it fills; `remaining` warns as it empties.
 */
export function Meter({
  ref,
  ...props
}: {
  label: string;
  value: number;
  max: number;
  min?: number;
  kind?: 'usage' | 'remaining';
  size?: 'sm' | 'md';
  className?: string;
  ref?: Ref<HTMLMeterElement>;
}): JSX.Element {
  const min = props.min ?? 0;
  const value = Math.min(props.max, Math.max(min, props.value));
  const size = props.size === 'md' ? 'h-2' : 'h-1.5';
  const className = [size, props.className].filter((c) => c !== undefined).join(' ');
  const range = props.max - min;
  const thresholds =
    props.kind === 'remaining'
      ? { low: min + range * 0.25, optimum: props.max }
      : { high: min + range * 0.8, optimum: min };
  return (
    <meter
      ref={ref}
      aria-label={props.label}
      className={className}
      min={min}
      max={props.max}
      value={value}
      {...thresholds}
    />
  );
}
