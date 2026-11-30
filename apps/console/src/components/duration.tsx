import type { JSX } from 'react';
import { formatDuration } from './time.js';

/** A wire duration in mono with fixed-width digits, so a column of them lines up (REQ-242). */
export function Duration(props: { ms: number | null }): JSX.Element {
  return <span className="font-mono tabular-nums">{formatDuration(props.ms)}</span>;
}
