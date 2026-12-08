import { useState, type JSX } from 'react';
import type { AiSpendAnomaly } from '@relay/contract';
import { ApiError } from '../api/api-fetch.js';
import { formatDay } from '../app/ai-forecast.js';
import { hrefFor } from '../app/router.js';
import { acknowledgedText, amountText, driverText, openAnomalies } from '../app/spend-anomaly.js';
import { useWorkspaceRole } from '../app/use-signed-in.js';
import { Button } from '../components/button.js';
import { Loading } from '../components/loading.js';
import { useAcknowledgeSpendAnomaly, useSpendAnomalies } from '../hooks/use-ai-spend.js';

/** How many open flags the overview's attention list shows. */
export const ANOMALY_ROWS = 5;

/** A failed read is a hint gone missing, not an outage: a line and a named retry, no alert. */
function Unavailable(props: { onRetry: () => void }): JSX.Element {
  return (
    <p className="m-0 flex flex-wrap items-center gap-2 text-sm text-fg-muted">
      The spend flags couldn&apos;t load.
      <Button variant="secondary" onClick={props.onRetry}>
        Retry the spend flags
      </Button>
    </p>
  );
}

function Subject(props: { anomaly: AiSpendAnomaly }): JSX.Element {
  const { anomaly } = props;
  return anomaly.subject_kind === 'workflow' ? (
    <a href={hrefFor({ name: 'workflow', workflowId: anomaly.subject })} className="font-mono">
      {anomaly.subject}
    </a>
  ) : (
    <span className="font-mono">{anomaly.subject}</span>
  );
}

/** One sentence: subject, day, amounts and cause. Model text is rendered as text only. */
function Sentence(props: { anomaly: AiSpendAnomaly; id?: string }): JSX.Element {
  const { anomaly } = props;
  return (
    <p className="m-0" id={props.id}>
      <Subject anomaly={anomaly} /> on {formatDay(anomaly.day)}: {amountText(anomaly)}. Cause:{' '}
      {driverText(anomaly.driver)}.
    </p>
  );
}

function outcomeText(error: unknown): string {
  if (error instanceof ApiError && error.status === 404) {
    return 'That flag is no longer there. The list is fresh again.';
  }
  if (error instanceof ApiError && error.status === 403) {
    return 'Only owners and admins can acknowledge a flag.';
  }
  return error instanceof Error ? error.message : 'The flag couldn’t be acknowledged.';
}

/** The usage page's flags (REQ-598): every recent flag, with acknowledge for owners and admins. */
export function SpendAnomalies(): JSX.Element {
  const q = useSpendAnomalies();
  const ack = useAcknowledgeSpendAnomaly();
  const role = useWorkspaceRole();
  const canAck = role === 'owner' || role === 'admin';
  const [outcome, setOutcome] = useState('');

  const acknowledge = (a: AiSpendAnomaly): void => {
    setOutcome('');
    ack.mutate(a.id, {
      onSuccess: ({ anomaly, already }) => {
        setOutcome(
          already
            ? `${anomaly.acknowledged_by ?? 'Someone'} had already acknowledged the flag for ${anomaly.subject}.`
            : `Acknowledged the flag for ${anomaly.subject}.`,
        );
      },
      onError: (error) => {
        setOutcome(outcomeText(error));
      },
    });
  };

  let body: JSX.Element;
  if (q.isPending) body = <Loading />;
  else if (q.isError) body = <Unavailable onRetry={() => void q.refetch()} />;
  else if (q.data.anomalies.length === 0) {
    body = (
      <p className="m-0 text-sm text-fg-muted">
        No workflow or model spent far above its usual day lately.
      </p>
    );
  } else {
    body = (
      <ul className="m-0 grid list-none gap-2 p-0 text-sm">
        {q.data.anomalies.map((a) => {
          const done = acknowledgedText(a);
          return (
            <li key={a.id} className="grid gap-1 rounded-control border border-border p-2">
              <Sentence anomaly={a} id={`${a.id}-text`} />
              {done !== null ? (
                <p className="m-0 text-xs text-fg-muted">{done}</p>
              ) : (
                canAck && (
                  <div>
                    <Button
                      variant="secondary"
                      disabled={ack.isPending && ack.variables === a.id}
                      aria-describedby={`${a.id}-text`}
                      onClick={() => {
                        acknowledge(a);
                      }}
                    >
                      Acknowledge
                    </Button>
                  </div>
                )
              )}
            </li>
          );
        })}
      </ul>
    );
  }
  return (
    <section aria-labelledby="ai-anomalies-title" className="grid content-start gap-2">
      <h2 id="ai-anomalies-title" className="m-0 text-base">
        AI spend flags
      </h2>
      <p className="m-0 max-w-prose text-sm text-fg-muted">
        A workflow or model is flagged when a UTC day&apos;s spend, or its cost per run, sits far
        above its median over the 28 days before.
      </p>
      {/* Mounted from the start, so a screen reader announces each outcome. */}
      <p role="status" className="m-0 text-sm empty:hidden">
        {outcome}
      </p>
      {body}
    </section>
  );
}

/**
 * The overview's part of "Needs attention" (REQ-598): open flags only. `clear` tells the caller
 * whether the list answered with none, so a failed read is never an all-clear.
 */
export function useOpenSpendAnomalies(enabled: boolean): {
  clear: boolean;
  view: JSX.Element | null;
} {
  const q = useSpendAnomalies(enabled);
  // Off: no read, and nothing here stands between the page and its all-clear.
  if (!enabled) return { clear: true, view: null };
  if (q.isPending) return { clear: false, view: null };
  if (q.isError) {
    return { clear: false, view: <Unavailable onRetry={() => void q.refetch()} /> };
  }
  const rows = openAnomalies(q.data.anomalies).slice(0, ANOMALY_ROWS);
  if (rows.length === 0) return { clear: true, view: null };
  return {
    clear: false,
    view: (
      <>
        <h3 className="m-0 text-sm font-medium">AI spend flags, newest first</h3>
        <ul className="m-0 grid list-none gap-1 p-0 text-sm">
          {rows.map((a) => (
            <li key={a.id}>
              <Sentence anomaly={a} />
            </li>
          ))}
        </ul>
        <a href={hrefFor({ name: 'ai_usage' })} className="text-sm">
          All AI spend flags
        </a>
      </>
    ),
  };
}
