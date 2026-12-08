import { useEffect, type JSX } from 'react';
import { hrefFor } from '../app/router.js';
import { markSampleRunSeen } from '../getting-started/checklist.js';
import { SAMPLE_RUN } from '../getting-started/sample-run.js';
import { RunPlayback } from '../graph/run-playback.js';

const stepHref = (seq: number): string => `${hrefFor({ name: 'sample_run' })}?step=${String(seq)}`;

/**
 * `#/getting-started/sample-run` (REQ-365): a recorded Expense approval run in the playback
 * graph. Nothing here calls the api, so watching it starts no run and opens no approval.
 */
export function SampleRunPage(props: { step: number | null }): JSX.Element {
  useEffect(() => {
    markSampleRunSeen();
  }, []);
  return (
    <section aria-labelledby="sample-run-title" className="grid gap-3">
      <h1 id="sample-run-title" className="m-0">
        Sample run
      </h1>
      <p className="m-0 max-w-prose text-sm text-fg-muted">
        A recorded run of the Expense approval workflow: a $240 expense goes over the $100 limit,
        waits for finance to approve it, then emails the employee. Press First step, then Play, to
        watch it one step at a time. This is a recording, so nothing runs in your workspace.
      </p>
      <RunPlayback run={SAMPLE_RUN} selectedStep={props.step} stepHref={stepHref} />
      <p className="m-0 text-sm">
        <a href={hrefFor({ name: 'overview' })}>Back to the overview</a>
      </p>
    </section>
  );
}
