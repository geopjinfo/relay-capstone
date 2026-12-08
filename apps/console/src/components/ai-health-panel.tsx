import type { JSX } from 'react';
import type { Workflow } from '@relay/contract';
import { driftText, share, spreadText } from '../app/ai-health.js';
import { useBootFlagsQuery } from '../hooks/use-profile.js';
import { useAiHealth } from '../hooks/use-workflow-console.js';
import { Skeleton } from './skeleton.js';

/**
 * How each ai step fared over the last 7 days (REQ-376, D-1811): passes, repairs, failures, the
 * enum spread and token percentiles. Production only; shown
 * when the draft or the serving version has ai steps.
 */
export function AiHealthPanel(props: { workflow: Workflow }): JSX.Element | null {
  const { workflow } = props;
  const boot = useBootFlagsQuery();
  const production = boot.data?.profile === 'production';
  // The api reads the serving version's ai steps, which a draft may have dropped, so production
  // always asks; a draft without ai steps shows the panel only once the answer names some.
  const draftHasAi = workflow.definition.nodes.some((n) => n.type === 'ai');
  const health = useAiHealth(workflow.id, production);
  const nodes = health.data?.nodes ?? [];
  if (!production || (!draftHasAi && nodes.length === 0)) return null;
  const ended = nodes.some((n) => n.steps > 0);
  return (
    <section aria-labelledby="ai-health-title" className="grid gap-2">
      <h2 id="ai-health-title">AI step health</h2>
      {health.isPending && <Skeleton label="Loading AI step health..." rows={2} />}
      {health.isError && (
        <p className="m-0 text-sm text-fg-muted">AI step health couldn&apos;t load.</p>
      )}
      {health.data !== undefined && (
        <>
          <p className="m-0 text-sm text-fg-muted">
            {health.data.capped
              ? `The newest ${String(health.data.runs_read)} runs of the last ${String(health.data.days)} days; older runs aren't counted.`
              : `${String(health.data.runs_read)} runs in the last ${String(health.data.days)} days.`}
          </p>
          {!ended && <p className="m-0 text-sm">No AI step ended in that time.</p>}
          {ended && (
            <div
              className="table-scroll"
              role="region"
              aria-label="AI step health by step"
              tabIndex={0}
            >
              <table>
                <thead>
                  <tr>
                    <th scope="col">Step</th>
                    <th scope="col">Ended</th>
                    <th scope="col">Passed</th>
                    <th scope="col">Repaired</th>
                    <th scope="col">Failed schema</th>
                    <th scope="col">Other failures</th>
                    <th scope="col">Tokens p50 / p95</th>
                    <th scope="col">Outputs</th>
                  </tr>
                </thead>
                <tbody>
                  {nodes.map((n) => (
                    <tr key={n.node_id}>
                      <th scope="row">
                        {n.node_id}
                        {!n.in_definition && (
                          <span className="text-fg-muted"> (not in this version)</span>
                        )}
                        {n.drift !== null && (
                          <div className="font-normal text-danger-text">{driftText(n.drift)}</div>
                        )}
                      </th>
                      <td className="tabular-nums">{n.steps}</td>
                      <td className="tabular-nums">{share(n.passed, n.steps)}</td>
                      <td className="tabular-nums">{share(n.repaired, n.steps)}</td>
                      <td className="tabular-nums">{share(n.schema_failed, n.steps)}</td>
                      <td className="tabular-nums">{share(n.other_failed, n.steps)}</td>
                      <td className="tabular-nums">
                        {n.tokens === null
                          ? '–'
                          : `${String(n.tokens.p50)} / ${String(n.tokens.p95)}`}
                      </td>
                      <td>
                        {n.enums.length === 0
                          ? '–'
                          : n.enums.map((e) => (
                              <div key={e.field}>
                                <span className="text-fg-muted">{e.field}:</span> {spreadText(e)}
                              </div>
                            ))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}
