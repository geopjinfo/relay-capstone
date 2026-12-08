import type { JSX } from 'react';
import { useSignedIn } from '../app/use-signed-in.js';
import { HINTS } from '../copy/copy.js';
import { dismissHint, useHintDismissed, type HintScreen } from '../help/hints.js';
import { Button } from './button.js';

/**
 * A screen's one tip (REQ-367): a note under the heading, never a popup or a tour. "Got it"
 * hides it for good and hands focus to the heading, which the caller passes in.
 */
export function ContextualHint(props: {
  screen: HintScreen;
  heading: () => HTMLElement | null;
}): JSX.Element | null {
  const signedIn = useSignedIn();
  const dismissed = useHintDismissed(props.screen);
  if (!signedIn || dismissed) return null;
  return (
    <div
      role="note"
      aria-label="Tip"
      className="flex flex-wrap items-center gap-2 rounded-control border border-border bg-subtle px-3 py-2 text-sm"
    >
      <p className="m-0 min-w-0 flex-1">
        <span className="font-medium">Tip: </span>
        {HINTS[props.screen]}
      </p>
      <Button
        variant="secondary"
        onClick={() => {
          // Focus moves before the note goes, so it never falls back to the page body.
          const heading = props.heading();
          if (heading !== null) {
            if (!heading.hasAttribute('tabindex')) heading.tabIndex = -1;
            heading.focus();
          }
          dismissHint(props.screen);
        }}
      >
        Got it
      </Button>
    </div>
  );
}
