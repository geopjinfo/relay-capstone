import { describe, expect, it } from 'vitest';
import { driftingNodes, spreadingValues } from '../../../src/lib/ai-drift.js';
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

describe('ai enum spread rule', () => {
  const v = (value: string, count: number, baselineCount: number) => ({
    workflowId: 'wf',
    nodeId: 'route',
    field: 'queue',
    value,
    count,
    baselineCount,
  });
  const flagged = (rows: Parameters<typeof spreadingValues>[0]) =>
    spreadingValues(rows).map((r) => [r.value, r.total, r.baselineTotal]);

  it('REQ-376: flags a value at 0.25 of the day, 0.20 above and three times its week, on the line included', () => {
    // 5/20 = 0.25 against 5/100 = 0.05: 0.20 higher and five times.
    expect(flagged([v('"a"', 5, 5), v('"b"', 15, 95)])).toEqual([['"a"', 20, 100]]);
    // 0.24 of the day: under the share floor.
    expect(flagged([v('"a"', 6, 0), v('"b"', 19, 100)])).toEqual([]);
    // 0.40 against 0.21: only 0.19 higher.
    expect(flagged([v('"a"', 8, 21), v('"b"', 12, 79)])).toEqual([]);
    // 0.60 against 0.30: 0.30 higher but only twice.
    expect(flagged([v('"a"', 12, 30), v('"b"', 8, 70)])).toEqual([]);
    // A value the week never gave counts as 0 there.
    expect(flagged([v('"a"', 10, 0), v('"b"', 10, 50)])).toEqual([['"a"', 20, 50]]);
  });

  it('REQ-376: needs 20 answers on the day and 50 in the week, per field and node', () => {
    expect(flagged([v('"a"', 10, 0), v('"b"', 9, 50)])).toEqual([]);
    expect(flagged([v('"a"', 10, 0), v('"b"', 10, 49)])).toEqual([]);
    // Another node's answers don't add to this one's totals.
    expect(
      flagged([v('"a"', 10, 0), v('"b"', 9, 50), { ...v('"b"', 30, 30), nodeId: 'other' }]),
    ).toEqual([]);
    // A value only the week had isn't flagged for its absence; the one that took its place is.
    expect(flagged([v('"a"', 0, 40), v('"b"', 20, 10)])).toEqual([['"b"', 20, 50]]);
  });
});
