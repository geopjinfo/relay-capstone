import { describe, expect, it } from 'vitest';
import { stepRows, type StepRow } from '../../../src/builder/steps-order.js';
import { definitionOf } from '../../support/definitions.js';
import { workflowFor } from '../../support/fixtures.js';

const brief = (rows: readonly StepRow[]) =>
  rows.map((r) => [r.id, r.depth, r.branch, r.reachable, r.repeated] as const);

describe('Steps list order (REQ-317)', () => {
  it('REQ-317: lists steps in run order with a condition branch nested under it, Yes first', () => {
    const rows = stepRows(workflowFor('wf_support_triage').definition);
    expect(brief(rows)).toEqual([
      ['classify', 0, null, true, false],
      ['route', 0, null, true, false],
      ['refund_gate', 1, 'Yes', true, false],
      ['issue_refund', 1, null, true, false],
      ['notify_customer', 1, null, true, false],
      ['notify_support', 1, 'No', true, false],
    ]);
    expect(rows[1]?.ways).toEqual([
      { label: 'Yes', port: 'on_true', target: 'refund_gate' },
      { label: 'No', port: 'on_false', target: 'notify_support' },
    ]);
    expect(rows[4]?.ways).toEqual([{ label: 'Then', port: 'next', target: null }]);
  });

  it('REQ-317: a loop or a join names a step already listed instead of listing it again', () => {
    const rows = stepRows(workflowFor('wf_runaway').definition);
    expect(rows.map((r) => r.id)).toEqual(['check_order', 'is_shipped', 'done', 'hold']);
    expect(rows[3]?.ways).toEqual([{ label: 'Then', port: 'next', target: 'check_order' }]);

    const join = stepRows(
      definitionOf([
        ['gate', 'condition', 'a', 'b'],
        ['a', 'notify', 'shared'],
        ['b', 'notify', 'shared'],
        ['shared', 'notify', null],
      ]),
    );
    expect(brief(join).map(([id, depth]) => [id, depth])).toEqual([
      ['gate', 0],
      ['a', 1],
      ['shared', 1],
      ['b', 1],
    ]);
  });

  it('REQ-317: steps the trigger never reaches follow, and a repeated id is flagged', () => {
    const def = definitionOf([
      ['first', 'notify', null],
      ['orphan', 'notify', 'tail'],
      ['tail', 'notify', null],
      ['first', 'notify', 'tail'],
    ]);
    expect(brief(stepRows(def))).toEqual([
      ['first', 0, null, true, false],
      ['orphan', 0, null, false, false],
      ['tail', 0, null, false, false],
      ['first', 0, null, false, true],
    ]);
    // Each row is one node of the definition, even when two share an id.
    expect(stepRows(def).map((r) => r.index)).toEqual([0, 1, 2, 3]);
  });

  it('REQ-317: no entry lists every step as never run; a link to a missing step is kept', () => {
    const def = { ...definitionOf([['a', 'notify', 'ghost']]), entry: '' };
    const rows = stepRows(def);
    expect(brief(rows)).toEqual([['a', 0, null, false, false]]);
    expect(rows[0]?.ways).toEqual([{ label: 'Then', port: 'next', target: 'ghost' }]);
  });

  it('REQ-317: a long chain of nested conditions walks without recursion', () => {
    const n = 5000;
    const def = definitionOf(
      Array.from(
        { length: n },
        (_, i) =>
          [`c${String(i)}`, 'condition', i + 1 < n ? `c${String(i + 1)}` : null, null] as const,
      ),
    );
    const rows = stepRows(def);
    expect(rows).toHaveLength(n);
    expect(rows[n - 1]?.depth).toBe(n - 1);
  });
});
