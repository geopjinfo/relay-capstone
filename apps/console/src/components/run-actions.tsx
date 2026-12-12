import { lazy, Suspense, type JSX } from 'react';
import type { Run } from '@relay/contract';
import { useSignedIn } from '../app/use-signed-in.js';
import { isTerminal } from '../hooks/polling.js';
import { useRecoveryAction } from '../hooks/use-profile.js';
import { Button } from './button.js';
import { CancelRunButton } from './cancel-run-button.js';

// The re-run confirm is v2 only, so a lazy chunk: token tabs never load it (REQ-244 budget).
const RerunButton = lazy(async () => {
  const m = await import('./rerun-button.js');
  return { default: m.RerunButton };
});

// Recovery is production only behind RELAY_RECOVERY (REQ-581); its dialog is lazy too.
const RecoverButton = lazy(async () => {
  const m = await import('./recover-button.js');
  return { default: m.RecoverButton };
});

/**
 * A run's actions (REQ-251), sized to drop into a run header: v1's Cancel run (REQ-035) and, for
 * a signed-in session once the run has finished, Re-run (REQ-230). Cancel always sits at the same
 * place in the tree, outside any Suspense, so neither the re-run chunk arriving nor a sign-in
 * remounts it and loses a cancel in flight, and its outcome stays announced beside Re-run. A
 * signed-in cancel confirms first (REQ-362); a token tab renders exactly v1's button. A failed
 * run gets Recover when the api serves recovery (REQ-582).
 */
export function RunActions(props: { run: Run }): JSX.Element {
  const { run } = props;
  const signedIn = useSignedIn();
  // Asking for a plan the api doesn't serve would be a 404, so check the flags first (REQ-582).
  const recovery = useRecoveryAction(signedIn) && run.status === 'failed';
  return (
    <>
      {signedIn && isTerminal(run.status) && (
        // A placeholder holds Re-run's place while its chunk loads, so the page never paints without it (#786).
        <Suspense
          fallback={
            <Button variant="secondary" disabled>
              Re-run<span className="visually-hidden">, loading</span>
            </Button>
          }
        >
          <RerunButton run={run} />
        </Suspense>
      )}
      {recovery && (
        <Suspense fallback={null}>
          <RecoverButton run={run} />
        </Suspense>
      )}
      <CancelRunButton run={run} confirm={signedIn} />
    </>
  );
}
