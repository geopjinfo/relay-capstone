import { lazy, Suspense, useEffect, useMemo, useRef, type JSX } from 'react';
import type { Run, RunLinks, RunSecretBinding } from '@relay/contract';
import { useAnnounceChange } from '../app/announcer.js';
import { hrefFor } from '../app/router.js';
import { runStepHref } from '../app/run-step.js';
import { formatDuration } from '../components/time.js';
import { FactStrip, FactTile } from '../components/fact-strip.js';
import { PageHeader } from '../components/page-header.js';
import { middleTruncate } from '../components/id-cell.js';
import { Panel } from '../components/panel.js';
import { EmptyState } from '../components/empty-state.js';
import { ErrorBanner } from '../components/error-banner.js';
import { FieldsView } from '../components/fields-view.js';
import { FieldsWithJson } from '../components/fields-with-json.js';
import { JsonView } from '../components/json-view.js';
import { Loading } from '../components/loading.js';
import { RelativeTime } from '../components/relative-time.js';
import { ApprovalReceipts } from '../components/approval-receipts.js';
import { WaitReasonChip } from '../components/wait-reason-chip.js';
import { RunActions } from '../components/run-actions.js';
import { RunCallouts } from '../components/run-callouts.js';
import { SectionBoundary } from '../components/section-boundary.js';
import { RunStory } from '../components/run-story.js';
import { latestNews, runStory } from '../narrator/run-story.js';
import { plainText } from '@relay/contract/narrate';
import { RunWaterfall } from '../components/run-waterfall.js';
import { LiveStatusChip } from '../components/live-status-chip.js';
import { StepInspector } from '../components/step-inspector.js';
import { TechnicalDetails } from '../components/technical-details.js';
import { useView } from '../app/view.js';
import { useRun, useRunVersion } from '../hooks/use-runs.js';
import {
  useAiRequestLogNav,
  useAiUsageNav,
  useApprovalReceiptsOn,
  useBootFlagsQuery,
  useWaitReasonOn,
} from '../hooks/use-profile.js';
import { useRunAiCost } from '../hooks/use-run-ai-cost.js';
import { useSignedIn } from '../app/use-signed-in.js';
import { formatMicros, stepAiRequestsHref } from '../app/ai-request-filter.js';
import { runSpendCapped } from '../app/ai-usage.js';

/** The [status, newest line] pair the announcer keys on. */
function readNews(value: string): [string, string] {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed)) return ['', ''];
  const status: unknown = parsed[0];
  const line: unknown = parsed[1];
  return [typeof status === 'string' ? status : '', typeof line === 'string' ? line : ''];
}

// The graph view (REQ-249) is the builder canvas, so it loads with the lazy builder chunk; its
// playback (REQ-354) comes with it.
const RunPlayback = lazy(async () => {
  const m = await import('../graph/run-playback.js');
  return { default: m.RunPlayback };
});

const TERM = 'text-fg-muted';
const VALUE = 'm-0';

/**
 * What the run's model calls cost, beside its tokens (REQ-418 part two): only where the api
 * books spend, and only once the run has used tokens, so other runs make no call.
 */
function RunAiCost(props: { run: Run }): JSX.Element | null {
  const { run } = props;
  const shown = useAiUsageNav(useSignedIn()) && run.ai_tokens_used > 0;
  const spend = useRunAiCost(run, shown);
  if (!shown) return null;
  const total = spend.data?.total;
  const capped = spend.data !== undefined && runSpendCapped(run, spend.data);
  let text: string;
  if (total !== undefined) {
    text =
      total.calls === 0
        ? 'not booked'
        : `${formatMicros(total.cost_micros)}${
            total.unpriced_calls > 0 ? ` (${String(total.unpriced_calls)} unpriced)` : ''
          }`;
  } else {
    text = spend.isError ? 'unknown' : '…';
  }
  return (
    <FactTile
      term="AI cost"
      mono
      value={
        <>
          {text}
          {capped && total !== undefined && ', first 31 days'}
        </>
      }
    />
  );
}

/**
 * "Ran on v7 (current v9)" (REQ-374): the version a run executes, and a link to the workflow's
 * comparison when another version serves now. Nothing while it loads, fails or has no version.
 */
function RunVersionNote(props: { runId: string }): JSX.Element | null {
  const read = useRunVersion(props.runId);
  const v = read.data;
  if (v === undefined || v.workflow_version === null) return null;
  const ran = v.workflow_version;
  const current = v.current_version;
  const compare =
    current === null
      ? null
      : `${hrefFor({ name: 'workflow', workflowId: v.workflow_id })}?${new URLSearchParams({
          from: String(ran),
          to: String(current),
        }).toString()}`;
  return (
    <span className="text-sm">
      Ran on v{ran}
      {compare !== null && current !== ran && (
        <>
          {' '}
          (<a href={compare}>current v{current}</a>)
        </>
      )}
    </span>
  );
}

/**
 * The run that called this one and the runs it called (REQ-285). Only a production api with
 * sub-workflows on sends them, so on every other run this renders nothing.
 */
function CallLinks(props: { run: Run & RunLinks }): JSX.Element | null {
  const { parent_run: parent, child_runs: children = [] } = props.run;
  if (parent === undefined && children.length === 0) return null;
  return (
    <div className="grid gap-1 text-sm">
      {parent !== undefined && (
        <p className="m-0">
          Called by step {parent.step_seq} of{' '}
          <a href={runStepHref(parent.run_id, parent.step_seq)}>{parent.run_id}</a>
        </p>
      )}
      {children.length > 0 && (
        <div>
          <p className="m-0 text-fg-muted">Called runs</p>
          <ul aria-label="Called runs" className="m-0 list-none p-0">
            {children.map((c) => (
              <li key={c.run_id} className="flex flex-wrap items-center gap-x-2">
                <span className="text-fg-muted">Step {c.step_seq}</span>
                <a href={hrefFor({ name: 'run', runId: c.run_id })}>{c.workflow_id}</a>
                <LiveStatusChip status={c.status} labelled />
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/**
 * The tenant whose key started the run (REQ-384, D-1873); only a production api with secret
 * bindings on sends it, and only to members. The Developer view adds which names were swapped.
 */
function TenantFact(props: { run: Run & RunSecretBinding; simple: boolean }): JSX.Element | null {
  const binding = props.run.secret_binding;
  if (binding === undefined) return null;
  const swapped = Object.entries(binding.aliases)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, bound]) => (name === bound ? name : `${name} from ${bound}`));
  return (
    <FactTile
      term="Tenant"
      value={
        <>
          <span className="rounded-control bg-subtle px-1.5 font-mono text-xs">
            {binding.tenant}
          </span>
          {!props.simple && swapped.length > 0 && (
            <span className="text-fg-muted"> secrets: {swapped.join(', ')}</span>
          )}
        </>
      }
    />
  );
}

/** The workflow the run belongs to and the version it ran, as the page's eyebrow (D-2352). */
function Eyebrow(props: { run: Run }): JSX.Element {
  const { run } = props;
  const simple = useView() === 'simple';
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1 normal-case">
      <a href={hrefFor({ name: 'workflow', workflowId: run.workflow_id })}>{run.workflow_name}</a>
      {!simple && <span className="font-mono text-xs">{run.workflow_id}</span>}
      <RunVersionNote runId={run.run_id} />
    </span>
  );
}

/** The run's numbers as a fact strip, then where it came from (REQ-245, D-2167). */
function Summary(props: { run: Run; now: number }): JSX.Element {
  const { run, now } = props;
  const simple = useView() === 'simple';
  return (
    <div className="grid gap-2">
      <FactStrip
        facts={[
          { term: 'Trigger', value: run.trigger_type },
          { term: 'Created', value: <RelativeTime value={run.created_at} now={now} /> },
          { term: 'Duration', value: formatDuration(run.duration_ms), mono: true },
          {
            term: 'Steps',
            value: `${String(run.steps_executed)} of ${String(run.max_steps)}`,
            mono: true,
          },
          { term: 'AI tokens', value: run.ai_tokens_used, mono: true },
        ]}
      >
        <RunAiCost run={run} />
        <TenantFact run={run} simple={simple} />
      </FactStrip>
      {run.rerun_of !== undefined && (
        <p className="m-0 text-sm">
          Re-run of <a href={hrefFor({ name: 'run', runId: run.rerun_of })}>{run.rerun_of}</a>
        </p>
      )}
      <CallLinks run={run} />
    </div>
  );
}

/**
 * The v2 run detail (REQ-245) for a signed-in session: a header and fact strip, the run's error or
 * why it waits (with Approve and Reject on a waiting gate), the steps as a waterfall, and the
 * step named in the URL in a tabbed inspector. It polls like v1 until the run ends.
 */
export function RunInspector(props: { runId: string; step: number | null }): JSX.Element {
  const { runId } = props;
  const run = useRun(runId);
  const simple = useView() === 'simple';
  // The retries route is production only (REQ-386); other profiles never ask for it.
  const retries = useBootFlagsQuery().data?.profile === 'production';
  const signedIn = useSignedIn();
  const receiptsOn = useApprovalReceiptsOn(signedIn);
  const waitReasonOn = useWaitReasonOn(signedIn);
  const aiRequestLogOn = useAiRequestLogNav(signedIn);
  // Said through the shared announcer, at most once per 5 s for this run (REQ-253a).
  const data = run.data;
  const story = useMemo(
    () => (data === undefined ? [] : runStory(data)),
    // A poll that changes only counters or times leaves the story as it was.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data?.definition, data?.steps, data?.status],
  );
  // One announcement for each poll's news, so the run's status and its newest step (REQ-361)
  // never overwrite each other in the shared live region.
  const news = latestNews(story);
  useAnnounceChange(
    `run:${runId}`,
    run.isFetchedAfterMount && data !== undefined
      ? JSON.stringify([
          data.status,
          news === undefined ? '' : `${String(news.step_seq)}:${news.state}:${news.text}`,
        ])
      : undefined,
    (now, was) => {
      const [status, line] = readNews(now);
      const [oldStatus, oldLine] = readNews(was);
      const said: string[] = [];
      if (line !== oldLine && news !== undefined)
        said.push(`${plainText(news.node_id)}: ${news.text}`);
      if (status !== oldStatus) said.push(`Run status: ${status}`);
      return said.length === 0 ? null : said.join(' ');
    },
  );
  // The poll's time, so render stays pure and relative times move on with each poll.
  const now = run.dataUpdatedAt;
  const stepHref = (seq: number): string => runStepHref(runId, seq);
  const step =
    props.step === null ? undefined : run.data?.steps.find((s) => s.step_seq === props.step);

  // Opening a step from the timeline moves focus to the inspector, which sits beside or below.
  const opened = useRef<number | null>(props.step);
  useEffect(() => {
    if (props.step !== null && props.step !== opened.current && step !== undefined) {
      document.getElementById('step-title')?.focus();
    }
    opened.current = props.step;
  }, [props.step, step]);

  const timelineHint = (
    <span className="text-xs text-fg-muted">
      Bars to scale.
      {props.step === null && run.data !== undefined && run.data.steps.length > 0 && (
        <>
          {' '}
          <span>Pick a step to inspect it.</span>
        </>
      )}
    </span>
  );

  return (
    <section aria-labelledby="run-title" className="grid gap-4">
      <PageHeader
        titleId="run-title"
        eyebrow={run.data === undefined ? undefined : <Eyebrow run={run.data} />}
        title={
          <span className="flex flex-wrap items-baseline gap-2">
            Run
            {!simple && (
              <>
                {' '}
                {/*
                  Short on screen, as the preview titles a run; whole for screen readers and in
                  the title, and the Details list shows it in full.
                */}
                <span className="font-mono text-[0.8em] font-medium" title={runId}>
                  <span aria-hidden={middleTruncate(runId) !== runId ? true : undefined}>
                    {middleTruncate(runId)}
                  </span>
                  {middleTruncate(runId) !== runId && (
                    <span className="visually-hidden">{runId}</span>
                  )}
                </span>
              </>
            )}
          </span>
        }
        help={
          run.data === undefined ? undefined : (
            // The chips keep their words whole; on a phone the long id wraps instead.
            <span className="flex shrink-0 flex-wrap items-center gap-2 whitespace-nowrap">
              <LiveStatusChip status={run.data.status} labelled />
              <WaitReasonChip run={run.data} polledAt={now} enabled={waitReasonOn} />
            </span>
          )
        }
        actions={run.data === undefined ? undefined : <RunActions run={run.data} />}
      />
      {run.isPending && <Loading />}
      {run.isError && <ErrorBanner error={run.error} />}
      {run.data !== undefined && (
        <>
          <Summary run={run.data} now={now} />
          <RunCallouts run={run.data} now={now} stepHref={stepHref} />
          <RunStory lines={story} stepHref={stepHref} />
          <Panel titleId="run-timeline-title" title="Timeline" actions={timelineHint} flush>
            {run.data.steps.length === 0 ? (
              <EmptyState compact title="No steps yet." />
            ) : (
              <RunWaterfall
                steps={run.data.steps}
                runStart={run.data.started_at}
                runEnd={run.data.finished_at}
                now={now}
                selected={props.step}
                stepHref={stepHref}
              />
            )}
          </Panel>
          {/* The open step beside what started the run, as the preview pairs them (D-2352). */}
          <div
            className={`grid gap-4 ${
              props.step === null ? '' : 'xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] xl:items-start'
            }`}
          >
            {props.step !== null &&
              (step === undefined ? (
                <Panel
                  titleId="step-title"
                  title={`Step ${String(props.step)}`}
                  actions={
                    <a href={runStepHref(runId, null)} className="text-sm">
                      Close
                    </a>
                  }
                >
                  <p className="m-0 text-sm text-fg-muted">
                    Step {props.step} isn&apos;t in this run yet.
                  </p>
                </Panel>
              ) : (
                <StepInspector
                  key={step.step_seq}
                  step={step}
                  definition={run.data.definition}
                  steps={run.data.steps}
                  {...(retries ? { runId } : {})}
                  actions={
                    <>
                      {/* Only where the log opens, so the link never lands on a page that is off. */}
                      {step.type === 'ai' && aiRequestLogOn && (
                        <a href={stepAiRequestsHref(runId, step.step_seq)} className="text-sm">
                          Gateway calls
                        </a>
                      )}
                      <a href={runStepHref(runId, null)} className="text-sm">
                        Close step {step.step_seq}
                      </a>
                    </>
                  }
                />
              ))}
            <Panel titleId="trigger-input-title" title="Trigger input">
              {simple ? (
                // The Simple view's readers come for what was sent, so it has no JSON (REQ-360).
                <FieldsView
                  value={run.data.input}
                  schema={run.data.definition.usage?.input_schema}
                  label="Trigger input"
                />
              ) : (
                <FieldsWithJson
                  value={run.data.input}
                  schema={run.data.definition.usage?.input_schema}
                  label="Trigger input"
                />
              )}
            </Panel>
          </div>
          <Panel titleId="run-graph-title" title="Graph">
            <SectionBoundary fallback="The graph couldn't be drawn. The timeline above has every step.">
              <Suspense fallback={<Loading />}>
                <RunPlayback run={run.data} selectedStep={props.step} stepHref={stepHref} />
              </Suspense>
            </SectionBoundary>
          </Panel>
          <SectionBoundary fallback="The approval receipts couldn't be shown. Each approval keeps its own record.">
            <ApprovalReceipts run={run.data} enabled={receiptsOn} />
          </SectionBoundary>
          <TechnicalDetails about="run">
            {simple && (
              <dl className="m-0 grid grid-cols-[9rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
                <dt className={TERM}>Run id</dt>
                <dd className={`${VALUE} font-mono text-xs break-all`}>{runId}</dd>
                <dt className={TERM}>Workflow id</dt>
                <dd className={`${VALUE} font-mono text-xs break-all`}>{run.data.workflow_id}</dd>
              </dl>
            )}
            {/* The version this run executes, which can differ from the workflow's current one (REQ-004). */}
            <details>
              <summary>Definition snapshot</summary>
              <JsonView value={run.data.definition} label="Definition snapshot" />
            </details>
          </TechnicalDetails>
        </>
      )}
    </section>
  );
}
