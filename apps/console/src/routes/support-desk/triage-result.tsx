import type { JSX } from 'react';
import { hrefFor } from '../../app/router.js';
import { Button } from '../../components/button.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { Loading } from '../../components/loading.js';
import { resultOf } from './data.js';
import { useReplyDecision, useTriageRun } from './use-support-desk.js';

function ReplyDecision({ id, runId }: { id: string; runId: string }): JSX.Element {
  const { approval, decision, deciding, submit } = useReplyDecision(id, runId);
  if (approval.isPending) return <Loading />;
  if (approval.isError)
    return <ErrorBanner error={approval.error} onRetry={() => void approval.refetch()} />;
  const status = decision.data?.status ?? approval.data.status;
  return (
    <section aria-label="Reply decision">
      {status === 'pending' ? (
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={deciding}
            onClick={() => {
              submit('approve');
            }}
          >
            Approve
          </Button>
          <Button
            disabled={deciding}
            variant="destructive"
            onClick={() => {
              submit('reject');
            }}
          >
            Reject
          </Button>
        </div>
      ) : (
        <p role="status">Reply {status}.</p>
      )}
      {decision.isError && <ErrorBanner error={decision.error} />}
    </section>
  );
}

const ESCALATIONS: Readonly<Record<string, string>> = {
  model_escalated: 'Triage requested a human review.',
  low_confidence: 'Triage confidence was too low.',
  check_failed: 'The draft failed its checks.',
};

export function TriageResult({ runId }: { runId: string }): JSX.Element {
  const query = useTriageRun(runId);
  if (query.isPending) return <Loading />;
  if (query.isError)
    return <ErrorBanner error={query.error} onRetry={() => void query.refetch()} />;
  const run = query.data;
  const { draft, check, escalation, approvalId, refundReview } = resultOf(run);
  return (
    <section aria-label="Triage result">
      <h3>Triage result</h3>
      <p>
        <a href={hrefFor({ name: 'run', runId })}>View run</a>
      </p>
      <p role="status">Run status: {run.status.replaceAll('_', ' ')}.</p>
      {escalation !== undefined && <p>Escalated. {ESCALATIONS[escalation]}</p>}
      {draft !== undefined && (
        <>
          <h4>Reply draft</h4>
          <p className="whitespace-pre-wrap">{draft.reply}</p>
          <h4>Citations</h4>
          {draft.citations.length === 0 ? (
            <p>No citations.</p>
          ) : (
            <ul>
              {[...new Set(draft.citations)].map((citation) => (
                <li key={citation}>{citation}</li>
              ))}
            </ul>
          )}
        </>
      )}
      {check !== undefined && (
        <>
          <p>{check.pass ? 'Draft check passed.' : 'Draft check failed.'}</p>
          {check.issues.length > 0 && (
            <ul>
              {check.issues.map((issue, index) => (
                <li key={index}>
                  {issue.code.replaceAll('_', ' ')}: {issue.detail}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {approvalId != null && check?.pass === true && draft !== undefined && (
        <>
          {refundReview && (
            <p>Approving also starts a refund review for the ticket&apos;s order.</p>
          )}
          <ReplyDecision key={approvalId} id={approvalId} runId={runId} />
        </>
      )}
    </section>
  );
}
