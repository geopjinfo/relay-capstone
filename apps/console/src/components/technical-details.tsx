import type { JSX, ReactNode } from 'react';
import { useView } from '../app/view.js';

/**
 * What the Simple view keeps out of sight (REQ-359): ids, codes, raw JSON and attempts. The
 * Developer view shows them in place; the Simple view tucks them into a closed disclosure, so
 * nothing is lost, only one click away.
 */
export function TechnicalDetails(props: { children: ReactNode; className?: string }): JSX.Element {
  const view = useView();
  if (view === 'developer') return <>{props.children}</>;
  return (
    <details className={props.className}>
      <summary className="cursor-pointer text-sm text-fg-muted">Technical details</summary>
      <div className="mt-2 grid gap-2">{props.children}</div>
    </details>
  );
}
