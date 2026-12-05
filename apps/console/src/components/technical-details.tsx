import type { JSX, ReactNode } from 'react';
import { useView } from '../app/view.js';

/**
 * What the Simple view keeps out of sight (REQ-359): ids, codes, raw JSON and attempts. The
 * Developer view shows them in place; the Simple view tucks them into a closed disclosure, so
 * nothing is lost, only one click away. The element is the same in both views, so switching
 * keeps focus and the state of everything inside.
 */
export function TechnicalDetails(props: {
  children: ReactNode;
  /** Tells the page's disclosures apart for a screen reader, as in "Technical details: run". */
  about: string;
}): JSX.Element {
  const simple = useView() === 'simple';
  return (
    <details open={simple ? undefined : true} className="min-w-0">
      <summary hidden={!simple} className="cursor-pointer text-sm text-fg-muted">
        Technical details<span className="visually-hidden">: {props.about}</span>
      </summary>
      <div className={simple ? 'mt-2 grid gap-2' : 'grid gap-2'}>{props.children}</div>
    </details>
  );
}
