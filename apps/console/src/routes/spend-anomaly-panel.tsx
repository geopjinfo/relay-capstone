import { useMemo, useState, type JSX } from 'react';
import type { AiSpendAnomaly } from '@relay/contract';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError } from '../api/api-fetch.js';
import { queryKeys } from '../hooks/query-keys.js';
import { formatDay } from '../app/ai-forecast.js';
import { hrefFor } from '../app/router.js';
import {
  acknowledgedText,
  amountText,
  driverText,
  memberName,
  sentenceName,
  openAnomalies,
} from '../app/spend-anomaly.js';
import { useSessionUserId, useWorkspaceRole } from '../app/use-signed-in.js';
import { Button } from '../components/button.js';
import { Loading } from '../components/loading.js';
import { Panel, PANEL_LIST, PANEL_PAD, PANEL_ROW } from '../components/panel.js';
import {
  SpendAnomalyGone,
  useAcknowledgeSpendAnomaly,
  useSpendAnomalies,
} from '../hooks/use-ai-spend.js';
import { useMembers } from '../hooks/use-members.js';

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
  if (error instanceof SpendAnomalyGone) {
    return error.refreshed
      ? 'That flag is no longer there. The list is refreshed.'
      : "That flag is no longer there, and the list couldn't be read again.";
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
  const me = useSessionUserId();
  const canAck = role === 'owner' || role === 'admin';
  // Only owners and admins may read the roster; everyone else sees "another member".
  const members = useMembers(canAck);
  const roster = useMemo(
    () => new Map((members.data?.members ?? []).map((m) => [m.user_id, m.email])),
    [members.data],
  );
  const nameOf = (id: string): string => memberName(id, me, roster);
  // One line per flag acted on, so a second click never hides the first one's outcome.
  const [outcomes, setOutcomes] = useState<ReadonlyMap<string, string>>(new Map());
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());

  const settle = (id: string, text: string): void => {
    setOutcomes((prev) => new Map([...prev].filter(([k]) => k !== id)).set(id, text));
    setPending((prev) => new Set([...prev].filter((k) => k !== id)));
  };
  const acknowledge = (a: AiSpendAnomaly): void => {
    setPending((prev) => new Set(prev).add(a.id));
    ack.mutateAsync(a.id).then(
      ({ anomaly, already }) => {
        const who =
          anomaly.acknowledged_by === null
            ? 'Someone'
            : sentenceName(nameOf(anomaly.acknowledged_by));
        settle(
          a.id,
          already
            ? `${who} had already acknowledged the flag for ${anomaly.subject}.`
            : `Acknowledged the flag for ${anomaly.subject}.`,
        );
      },
      (error: unknown) => {
        settle(a.id, outcomeText(error));
      },
    );
  };

  let body: JSX.Element;
  if (q.isPending)
    body = (
      <div className={PANEL_PAD}>
        <Loading />
      </div>
    );
  else if (q.isError)
    body = (
      <div className={PANEL_PAD}>
        <Unavailable onRetry={() => void q.refetch()} />
      </div>
    );
  else if (q.data.anomalies.length === 0) {
    body = (
      <p className={`m-0 text-sm text-fg-muted ${PANEL_PAD}`}>
        No workflow or model spent far above its usual day lately.
      </p>
    );
  } else {
    body = (
      <ul className={`${PANEL_LIST} text-sm`}>
        {q.data.anomalies.map((a) => {
          const done = acknowledgedText(a, nameOf);
          return (
            <li key={a.id} className={`grid gap-1.5 ${PANEL_ROW}`}>
              <Sentence anomaly={a} id={`${a.id}-text`} />
              {done !== null ? (
                <p className="m-0 text-xs text-fg-muted">{done}</p>
              ) : (
                canAck && (
                  <div>
                    <Button
                      variant="secondary"
                      disabled={pending.has(a.id)}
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
    <Panel titleId="ai-anomalies-title" title="AI spend flags" flush>
      <p className={`m-0 max-w-prose border-b border-border text-sm text-fg-muted ${PANEL_PAD}`}>
        A workflow or model is flagged when a UTC day&apos;s spend, or its cost per run, sits far
        above its median over the 28 days before.
      </p>
      {/* Mounted from the start, so a screen reader announces each outcome. */}
      <div role="status" className={`m-0 grid gap-1 text-sm empty:hidden ${PANEL_PAD}`}>
        {[...outcomes].map(([id, text]) => (
          <p key={id} className="m-0">
            {text}
          </p>
        ))}
      </div>
      {body}
    </Panel>
  );
}

/**
 * The overview's part of "Needs attention" (REQ-598): open flags only. `clear` tells the caller
 * whether the list answered with none, so a failed read is never an all-clear, and neither are
 * flags not known yet. `loading` keeps the section's loading line up while either is pending.
 */
export function useOpenSpendAnomalies(gate: 'off' | 'unknown' | 'failed' | 'on'): {
  clear: boolean;
  loading: boolean;
  view: JSX.Element | null;
} {
  const queryClient = useQueryClient();
  const q = useSpendAnomalies(gate === 'on');
  // Truly off: no read, and nothing here stands between the page and its all-clear.
  if (gate === 'off') return { clear: true, loading: false, view: null };
  if (gate === 'unknown') return { clear: false, loading: true, view: null };
  if (gate === 'failed') {
    return {
      clear: false,
      loading: false,
      view: (
        <Unavailable
          onRetry={() => void queryClient.refetchQueries({ queryKey: queryKeys.flags() })}
        />
      ),
    };
  }
  if (q.isPending) return { clear: false, loading: true, view: null };
  if (q.isError) {
    return {
      clear: false,
      loading: false,
      view: <Unavailable onRetry={() => void q.refetch()} />,
    };
  }
  const rows = openAnomalies(q.data.anomalies).slice(0, ANOMALY_ROWS);
  if (rows.length === 0) return { clear: true, loading: false, view: null };
  return {
    clear: false,
    loading: false,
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
