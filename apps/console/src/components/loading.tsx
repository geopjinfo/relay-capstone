import type { JSX } from 'react';
import { Skeleton } from './skeleton.js';

/** A page's loading state: the skeleton, announced as "Loading..." (REQ-049, REQ-242). */
export function Loading(): JSX.Element {
  return <Skeleton />;
}
