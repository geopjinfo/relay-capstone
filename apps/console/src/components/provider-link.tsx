import { useEffect, useState, type JSX } from 'react';
import { markFreshSignIn } from '../app/fresh-sign-in.js';
import { buttonClass } from './button.js';
import { Spinner } from './spinner.js';

// A start that never left (the provider page refused to load, Escape pressed) frees the button.
const STUCK_MS = 15_000;

/**
 * "Continue with Google" and the like: a plain link to the provider's start route. Once pressed
 * it shows a spinner while the browser leaves and a second press does nothing. The spinner's slot
 * is always there, so the button keeps its width, and a status line says what is happening for
 * screen readers. Coming back with Back, or a start that never left, resets it. A press that
 * opens a new tab (modifier keys) leaves this one as it was.
 */
export function ProviderLink(props: {
  href: string;
  label: string;
  /** The provider's name for the status line, such as "Google". */
  provider: string;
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
  useEffect(() => {
    if (!leaving) return undefined;
    const timer = window.setTimeout(() => {
      setLeaving(false);
    }, STUCK_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [leaving]);
  return (
    <>
      <a
        className={buttonClass('secondary', `w-full ${props.className ?? ''}`)}
        href={props.href}
        aria-disabled={leaving}
        onClick={(event) => {
          if (leaving) {
            event.preventDefault();
            return;
          }
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          if (props.signsIn !== false) markFreshSignIn(true);
          setLeaving(true);
        }}
      >
        <span className="inline-grid size-3.5 shrink-0" aria-hidden="true">
          {leaving && <Spinner />}
        </span>
        {props.label}
      </a>
      <span role="status" className="sr-only">
        {leaving ? `Opening ${props.provider}...` : ''}
      </span>
    </>
  );
}
