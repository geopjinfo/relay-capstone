import { describe, expect, it } from 'vitest';
import { driftingNodes } from '../../../src/lib/ai-drift.js';
import { aiHealthNodes } from '../../../src/services/ai-health.js';

// REQ-376 part two, D-1812: the drift rule and the drift on the health read.

const node = (
  steps: number,
  troubled: number,
  baselineSteps: number,
  baselineTroubled: number,
) => ({
  workflowId: 'wf',
  nodeId: `n_${String(steps)}_${String(troubled)}_${String(baselineSteps)}_${String(baselineTroubled)}`,
  steps,
  troubled,
  baselineSteps,
  baselineTroubled,
});

describe('ai drift rule', () => {
  it('REQ-376: flags 0.10 higher and twice the week, on the line included, with enough steps', () => {
    const cases = [
      [node(20, 4, 50, 5), true], // 0.20 vs 0.10: on both lines
      [node(20, 3, 50, 5), false], // 0.15: not 0.10 higher
      [node(100, 40, 50, 15), false], // 0.40 vs 0.30: 0.10 higher, not twice
      [node(20, 2, 50, 0), true], // 0.10 vs 0: a clean week needs only the rise
      [node(20, 1, 50, 0), false], // 0.05 vs 0
      [node(19, 19, 50, 0), false], // too few steps on the day
      [node(20, 20, 49, 0), false], // too few in the week
      [node(30, 3, 70, 0), true], // 0.10 exactly, computed on counts
    ] as const;
    const flagged = new Set(driftingNodes(cases.map(([n]) => n)).map((n) => n.nodeId));
    expect(cases.map(([n]) => flagged.has(n.nodeId))).toEqual(cases.map(([, want]) => want));
  });

  it('REQ-376: a flagged node only a past version had still gets its row with the drift', () => {
    const rows = aiHealthNodes(
      [{ nodeId: 'pick', enums: [] }],
      [],
      [
        {
          id: 'adr_x',
          seq: '1',
          workflowId: 'wf',
          nodeId: 'gone',
          day: '2026-12-07',
          steps: 20,
          troubled: 5,
          baselineSteps: 50,
          baselineTroubled: 5,
        },
      ],
    );
    expect(rows.map((r) => [r.node_id, r.in_definition, r.steps, r.drift])).toEqual([
      ['pick', true, 0, null],
      [
        'gone',
        false,
        0,
        { day: '2026-12-07', rate: 0.25, baseline_rate: 0.1, steps: 20, baseline_steps: 50 },
      ],
    ]);
  });
});
