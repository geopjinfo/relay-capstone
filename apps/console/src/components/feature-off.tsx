import type { JSX, ReactNode } from 'react';
import { hrefFor } from '../app/router.js';
import { buttonClass } from './button.js';
import { EmptyState } from './empty-state.js';

/**
 * A page whose feature is off here (D-2350). The nav still links it, so the page teaches
 * instead of going blank: what the feature does, the one line that turns it on, and a link to
 * Features, where an admin sees every flag and its state.
 */
export function FeatureOff(props: {
  /** The feature's name, as the nav shows it: "Templates". */
  name: string;
  /** One sentence on what it does once on. */
  what: string;
  /** How to turn it on, naming the flag. */
  children: ReactNode;
}): JSX.Element {
  return (
    <EmptyState
      title={`${props.name}: off`}
      art="TURNED OFF HERE"
      action={
        <a
          href={hrefFor({ name: 'settings', page: 'features' })}
          className={buttonClass('secondary')}
        >
          See every feature
        </a>
      }
    >
      <p className="m-0 mb-2">{props.what}</p>
      <p className="m-0">{props.children}</p>
    </EmptyState>
  );
}
