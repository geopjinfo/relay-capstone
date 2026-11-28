import { useState, type JSX } from 'react';
import type { Run } from '@relay/contract';
import { hrefFor } from '../app/router.js';
import { CancelRunButton } from '../components/cancel-run-button.js';
import { JsonView } from '../components/json-view.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { StatusBadge } from '../components/status-badge.js';
import { StepDetail } from '../components/step-detail.js';
import { StepTraceTable } from '../components/step-trace-table.js';
import { formatDuration, Time } from '../components/time.js';
import { useRun } from '../hooks/use-runs.js';

function RunHeader(props: { run: Run }): JSX.Element {
  const { run } = props;
  return (
    <>
      <dl>
        <dt>Status</dt>
        <dd>
          <StatusBadge status={run.status} />
        </dd>
        <dt>Workflow</dt>
        <dd>
          <a href={hrefFor({ name: 'workflow', workflowId: run.workflow_id })}>{run.workflow_id}</a>
        </dd>
        <dt>Trigger</dt>
        <dd>{run.trigger_type}</dd>
        <dt>Steps</dt>
        <dd>
          {run.steps_executed} of {run.max_steps}
        </dd>
        <dt>AI tokens</dt>
        <dd>{run.ai_tokens_used}</dd>
        <dt>Created</dt>
        <dd>
          <Time value={run.created_at} />
        </dd>
        <dt>Finished</dt>
        <dd>
          <Time value={run.finished_at} />
        </dd>
        <dt>Duration</dt>
        <dd>{formatDuration(run.duration_ms)}</dd>
      </dl>
      <h3>Trigger input</h3>
      <JsonView value={run.input} label="Trigger input" />
      {run.error !== null && (
        <div role="note" aria-label="Run error">
          <p>
            <code>{run.error.code}</code>: {run.error.message}
          </p>
        </div>
      )}
    </>
  );
}

export function RunDetailPage(props: { runId: string }): JSX.Element {
  const run = useRun(props.runId);
  const [selected, setSelected] = useState<number | null>(null);
  const step = run.data?.steps.find((s) => s.step_seq === selected);
  return (
    <section aria-labelledby="run-title">
      <h2 id="run-title">Run {props.runId}</h2>
      {/* Announces polled status changes without moving focus (REQ-041). */}
      <p aria-live="polite" className="visually-hidden">
        {run.data !== undefined ? `Run status: ${run.data.status}` : ''}
      </p>
      {run.isPending && <Loading />}
      {run.isError && <ErrorBanner error={run.error} />}
      {run.data !== undefined && (
        <>
          <RunHeader run={run.data} />
          <CancelRunButton run={run.data} />
          {run.data.steps.length === 0 ? (
            <p>No steps yet.</p>
          ) : (
            <StepTraceTable steps={run.data.steps} selected={selected} onSelect={setSelected} />
          )}
          {step !== undefined && <StepDetail step={step} definition={run.data.definition} />}
          {/* The version this run executes, which can differ from the workflow's current one (REQ-004). */}
          <details>
            <summary>Definition snapshot</summary>
            <JsonView value={run.data.definition} label="Definition snapshot" />
          </details>
        </>
      )}
    </section>
  );
}
