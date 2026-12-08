import type { JSX } from 'react';
import type { Run } from '@relay/contract';
import { isTerminal } from '../hooks/polling.js';
import { useWaitReason } from '../hooks/use-wait-reason.js';

/**
 * Why a queued run isn't starting (REQ-382): its concurrency key is full, with the key's leased
 * runs against the limit. Only while the run hasn't finished, and only when `enabled`, so other
 * profiles and runs make no call.
 */
export function WaitReasonChip(props: {
  run: Pick<Run, 'run_id' | 'status'>;
  polledAt: number;
  enabled: boolean;
}): JSX.Element | null {
  const asking = props.enabled && !isTerminal(props.run.status);
  const read = useWaitReason(props.run.run_id, props.polledAt, asking);
  const waiting = asking ? read.data?.waiting : null;
  if (waiting === null || waiting === undefined) return null;
  return (
    // The queued chip's colours, in the sans of a labelled chip.
    <span
      className="status-badge inline-flex max-w-full items-baseline gap-1 max-md:wrap-anywhere"
      data-status="queued"
      data-labelled=""
      title="This run starts when one of the key's running runs ends."
    >
      Waiting: concurrency key <span className="font-mono break-all">{waiting.key}</span>{' '}
      <span aria-hidden="true">
        ({waiting.leased}/{waiting.limit})
      </span>
      <span className="sr-only">
        , {waiting.leased} of {waiting.limit} running
      </span>
    </span>
  );
}
