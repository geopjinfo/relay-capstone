import type { SimulationEvent } from '@relay/contract';

// Outside the builder chunk, so the template gallery's "Try it" (REQ-342) words results the same
// way as the builder's Simulation panel (REQ-335) without loading the canvas.
const sentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);
const plural = (n: number): string => `${String(n)} ${n === 1 ? 'step' : 'steps'}`;

/** One result line in words. Every line says what would happen, never what did. */
export function describeEvent(e: SimulationEvent): string {
  if (e.type === 'approval') {
    return `${e.node_id} would be ${e.decision === 'approve' ? 'approved' : 'rejected'} (simulated decision).`;
  }
  if (e.type === 'step') {
    if (e.pinned === true) return `${e.node_id} would use its pinned output.`;
    switch (e.status) {
      case 'succeeded':
        return `${e.node_id} would succeed.`;
      case 'failed':
        return `${e.node_id} would fail: ${sentence(e.error?.message ?? 'no reason given')}`;
      case 'retry':
        return `${e.node_id} would fail and try again (attempt ${String(e.attempt)}).`;
      case 'waiting':
        return e.node_type === 'approval'
          ? `${e.node_id} would wait for approval.`
          : `${e.node_id} would wait.`;
    }
  }
  switch (e.status) {
    case 'succeeded':
      return `The run would succeed after ${plural(e.steps_executed)}.`;
    case 'failed':
      return `The run would fail after ${plural(e.steps_executed)}${e.error === undefined ? '.' : `: ${sentence(e.error.message)}`}`;
    case 'cancelled':
      return `The run would be cancelled after ${plural(e.steps_executed)}.`;
    case 'stopped':
      return `Stopped after ${e.node_id ?? 'the chosen step'}, as asked.`;
    case 'budget_exceeded':
      return 'The simulation stopped early: it reached its limit of 500 events, 5 seconds or 256 KiB.';
  }
}
