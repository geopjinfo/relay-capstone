import type { JSX } from 'react';
import type { Step } from '@relay/contract';
import { formatDuration, Time } from './time.js';
import { StatusBadge } from './status-badge.js';

/** One row per step in `step_seq` order; the button picks the step shown below (REQ-031). */
export function StepTraceTable(props: {
  steps: readonly Step[];
  selected: number | null;
  onSelect: (stepSeq: number) => void;
}): JSX.Element {
  const steps = [...props.steps].sort((a, b) => a.step_seq - b.step_seq);
  return (
    <table>
      <caption>Step trace</caption>
      <thead>
        <tr>
          <th scope="col">Step</th>
          <th scope="col">Node</th>
          <th scope="col">Type</th>
          <th scope="col">Status</th>
          <th scope="col">Attempt</th>
          <th scope="col">Started</th>
          <th scope="col">Duration</th>
        </tr>
      </thead>
      <tbody>
        {steps.map((step) => (
          <tr key={step.step_seq}>
            <th scope="row">
              <button
                type="button"
                aria-pressed={props.selected === step.step_seq}
                onClick={() => {
                  props.onSelect(step.step_seq);
                }}
              >
                <span className="visually-hidden">Show step</span> {step.step_seq}
                <span className="visually-hidden">, {step.node_id}</span>
              </button>
            </th>
            <td>{step.node_id}</td>
            <td>{step.type}</td>
            <td>
              <StatusBadge status={step.status} />
            </td>
            <td>{step.attempt}</td>
            <td>
              <Time value={step.started_at} />
            </td>
            <td>{formatDuration(step.duration_ms)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
