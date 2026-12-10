import { useEffect, useRef, useState, type JSX } from 'react';
import { prefersReducedMotion } from './reduced.js';
import { tabHidden } from './visibility.js';

/** How long a KPI takes to count up on its first reveal: `--dur-slow` (ADR-0013). */
export const COUNT_UP_MS = 420;

/**
 * A number that counts up from zero once, when it first shows with `run` set, easing out over
 * COUNT_UP_MS. Assistive tech reads the final value from the start; the counting digits are
 * hidden from it. Later values just replace the number, and motion that is cut (REQ-348, a
 * hidden tab) shows the value at once.
 */
export function CountUp(props: {
  value: number;
  format: (n: number) => string;
  run: boolean;
}): JSX.Element {
  const [shown, setShown] = useState<number | null>(() =>
    props.run && props.value > 0 && !tabHidden() && !prefersReducedMotion() ? 0 : null,
  );
  // A poll can bring a new value mid-count; the count heads for the latest one.
  const target = useRef(props.value);
  useEffect(() => {
    target.current = props.value;
  });
  const counting = shown !== null;
  useEffect(() => {
    if (!counting) return;
    let start: number | null = null;
    let frame = 0;
    const tick = (now: number): void => {
      start ??= now;
      const t = Math.min((now - start) / COUNT_UP_MS, 1);
      if (t >= 1) {
        setShown(null);
        return;
      }
      const eased = 1 - (1 - t) ** 3;
      setShown(Math.round(target.current * eased));
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [counting]);
  if (shown === null) return <>{props.format(props.value)}</>;
  return (
    <>
      <span aria-hidden="true" data-counting="">
        {props.format(shown)}
      </span>
      <span className="visually-hidden">{props.format(props.value)}</span>
    </>
  );
}
