import { useEffect, useState, type JSX } from 'react';
import { markFreshSignIn } from '../app/fresh-sign-in.js';
import { buttonClass } from './button.js';
import { Spinner } from './spinner.js';

/**
 * "Continue with Google" and the like: a plain link to the provider's start route. Once pressed
 * it shows a spinner while the browser leaves, keeping its width so nothing beside it jumps, and
 * a second press does nothing. Coming back with the browser's Back button resets it.
 */
export function ProviderLink(props: {
  href: string;
  label: string;
  className?: string;
  /** False for a link from the account page, which is no new sign-in. */
  signsIn?: boolean;
}): JSX.Element {
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    const back = (event: PageTransitionEvent): void => {
      if (event.persisted) setLeaving(false);
    };
    window.addEventListener('pageshow', back);
    return () => {
      window.removeEventListener('pageshow', back);
    };
  }, []);
  return (
    <a
      className={buttonClass('secondary', `relative w-full ${props.className ?? ''}`)}
      href={props.href}
      aria-busy={leaving}
      aria-disabled={leaving}
      onClick={(event) => {
        if (leaving) {
          event.preventDefault();
          return;
        }
        if (props.signsIn !== false) markFreshSignIn(true);
        setLeaving(true);
      }}
    >
      {/* Placed over the padding rather than beside the label, so the button keeps its width. */}
      {leaving && (
        <span className="absolute left-3 grid" aria-hidden="true">
          <Spinner />
        </span>
      )}
      {props.label}
    </a>
  );
}
