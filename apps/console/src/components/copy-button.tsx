import { useEffect, useState, type JSX } from 'react';
import { Button } from './button.js';
import { Check, Copy, ICON } from './icons.js';

type CopyState = 'idle' | 'copied' | 'failed';
const RESET_MS = 2_000;

/**
 * Copies `value` to the clipboard (REQ-242). The outcome is announced in a polite live region
 * next to the button and shown by its icon, then reset after two seconds.
 */
export function CopyButton(props: { value: string; label: string }): JSX.Element {
  const [state, setState] = useState<CopyState>('idle');
  useEffect(() => {
    if (state === 'idle') return;
    const timer = setTimeout(() => {
      setState('idle');
    }, RESET_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [state]);
  const Icon = state === 'copied' ? Check : Copy;
  return (
    <>
      <Button
        variant="ghost"
        className="min-h-6 min-w-6 px-1 py-0.5"
        aria-label={props.label}
        onClick={() => {
          // Started inside a promise, so a missing clipboard (an insecure origin, an old
          // browser) lands in the failure branch like a refused write.
          void Promise.resolve()
            .then(() => navigator.clipboard.writeText(props.value))
            .then(
              () => {
                setState('copied');
              },
              () => {
                setState('failed');
              },
            );
        }}
      >
        <Icon {...ICON} />
      </Button>
      <span role="status" className="visually-hidden">
        {state === 'copied' ? 'Copied' : state === 'failed' ? "Couldn't copy" : ''}
      </span>
    </>
  );
}
