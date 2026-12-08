import { useId, type JSX } from 'react';
import { ApiError, type ApiClient } from '../../api/api-fetch.js';
import type { ChaosStats } from '../../api/demo-endpoints.js';
import { Button } from '../../components/button.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { useKillWorker } from './use-trial.js';

const COUNTERS: readonly { key: keyof ChaosStats; label: string }[] = [
  { key: 'kills', label: 'Workers killed' },
  { key: 'executed', label: 'Side effects carried out' },
  { key: 'replayed', label: 'Repeats answered from the record' },
  { key: 'duplicates', label: 'Side effects carried out twice' },
];

/**
 * The chaos demo's counters and what they mean (REQ-490 part two). They count every visitor's
 * runs, read from the mock services' own record of what they did.
 */
export function ChaosCounters(props: { stats: ChaosStats }): JSX.Element {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2">
      <h2 id={headingId}>Crash test</h2>
      <p>
        Start Slow order fulfillment, then press Kill worker while it sends an email or creates the
        shipment. Relay sends each of those with a key made of the run and the step. When a worker
        dies mid-call, the other worker takes the run over about 10 seconds later and sends the same
        call again with the same key, and the mock services answer from their record instead of
        acting twice.
      </p>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1">
        {COUNTERS.map((c) => (
          <div key={c.key} className="contents">
            <dt>{c.label}</dt>
            <dd className="font-mono">{props.stats[c.key]}</dd>
          </div>
        ))}
      </dl>
      <p>Side effects carried out twice should stay at 0, for every visitor, however many kills.</p>
    </section>
  );
}

/** A visitor's words for each refusal, so the page explains what happened instead of a code. */
function refusal(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  switch (error.code) {
    case 'not_leased':
      return 'No worker is holding this run right now: it is between steps or waiting out a delay. Press Kill worker while a step is running, such as an email or the shipment.';
    case 'too_soon': {
      // The client caps Retry-After at 10 s, so a capped value only says "10 s or more".
      const ms = error.retryAfterMs;
      const when =
        ms !== null && ms < 10_000
          ? `in ${String(Math.ceil(ms / 1000))} seconds`
          : 'within 30 seconds';
      return `Someone killed a worker less than 30 seconds ago. Try again ${when}.`;
    }
    case 'rate_limited':
      return 'Too many requests from your address. Wait a minute and try again.';
    case 'worker_not_killable':
      return 'The worker holding this run cannot be killed from the demo.';
    case null:
    default:
      return null;
  }
}

/** Kill the worker holding this run (REQ-490 part two); only while the run is running. */
export function KillWorker(props: {
  client: ApiClient;
  runId: string;
  running: boolean;
}): JSX.Element {
  const kill = useKillWorker(props.client, props.runId);
  const refused = refusal(kill.error);
  const noteId = useId();
  return (
    <div className="flex flex-col gap-2">
      <div>
        {/* aria-disabled while a press is in flight, so focus stays on the button. */}
        <Button
          variant="secondary"
          disabled={!props.running}
          aria-disabled={kill.isPending}
          aria-describedby={props.running ? undefined : noteId}
          onClick={() => {
            if (!kill.isPending) kill.mutate();
          }}
        >
          {kill.isPending ? 'Killing…' : 'Kill worker'}
        </Button>
      </div>
      {!props.running && <p id={noteId}>You can kill a worker only while the run is running.</p>}
      <p aria-live="polite">
        {kill.isSuccess
          ? 'Worker killed. Another worker takes this run over in about 10 seconds and repeats the step with the same key.'
          : (refused ?? '')}
      </p>
      {kill.isError && refused === null && <ErrorBanner error={kill.error} />}
    </div>
  );
}
