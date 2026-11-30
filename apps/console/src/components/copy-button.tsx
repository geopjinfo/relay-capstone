import { useEffect, useState, type JSX } from 'react';
import { Button } from './button.js';
import { Check, Copy, ICON } from './icons.js';

type CopyState = 'idle' | 'copied' | 'failed';
const RESET_MS = 2_000;
const MESSAGE: Readonly<Record<CopyState, string>> = {
  idle: '',
  copied: 'Copied',
  failed: "Couldn't copy",
};

/**
 * Copies `value` to the clipboard (REQ-242). The outcome is announced in a polite live region
 * next to the button and shown by its icon, then reset after two seconds. Each click counts,
 * so a second copy restarts the timer and is announced again.
 *
 * The live region is `aria-live`, not `role="status"`: a table of ids would otherwise put
 * dozens of status regions on a page next to its one loading status.
 */
export function CopyButton(props: { value: string; label: string }): JSX.Element {
  const [{ state, seq }, setResult] = useState<{ state: CopyState; seq: number }>({
    state: 'idle',
    seq: 0,
  });
  const setState = (next: CopyState) => {
    setResult((prev) => ({ state: next, seq: prev.seq + 1 }));
  };
  useEffect(() => {
    if (state === 'idle') return;
    const timer = setTimeout(() => {
      setState('idle');
    }, RESET_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [state, seq]);
  const Icon = state === 'copied' ? Check : Copy;
  return (
    <>
      <Button
        variant="ghost"
        className="min-h-6 min-w-6 px-1! py-0.5!"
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
      <span aria-live="polite" aria-atomic="true" className="visually-hidden">
        {/* A new node per click, so the same message is read again. */}
        <span key={seq}>{MESSAGE[state]}</span>
      </span>
    </>
  );
}
