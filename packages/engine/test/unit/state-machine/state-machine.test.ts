import { readFileSync } from 'node:fs';
import { RUN_STATUSES as CONTRACT_RUN_STATUSES } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { DomainError } from '../../../src/errors.js';
import {
  assertRunTransition,
  assertStepTransition,
  canTransitionRun,
  canTransitionStep,
  isOpenStep,
  isTerminalRun,
  RUN_STATUSES,
  RUN_TRANSITIONS,
  runStateDiagram,
  STEP_STATUSES,
  type RunStatus,
} from '../../../src/state-machine/state-machine.js';

describe('run state machine', () => {
  it('REQ-020: uses exactly the contract status set', () => {
    expect([...RUN_STATUSES]).toEqual([...CONTRACT_RUN_STATUSES]);
    const used = new Set(
      RUN_TRANSITIONS.flatMap((t) => (t.from === null ? [t.to] : [t.from, t.to])),
    );
    expect([...used].sort()).toEqual([...RUN_STATUSES].sort());
  });

  it('REQ-020: allows the SAD section 8 transitions', () => {
    const allowed: [RunStatus | null, RunStatus][] = [
      [null, 'queued'],
      ['queued', 'running'],
      ['queued', 'cancelled'],
      ['running', 'running'],
      ['running', 'waiting_approval'],
      ['waiting_approval', 'running'],
      ['waiting_approval', 'cancelled'],
      ['running', 'succeeded'],
      ['running', 'failed'],
      ['running', 'cancelled'],
    ];
    for (const [from, to] of allowed)
      expect(canTransitionRun(from, to), `${String(from)} -> ${to}`).toBe(true);
  });

  it('REQ-020: refuses every other transition, including any move out of a terminal status', () => {
    const allowed = new Set(RUN_TRANSITIONS.map((t) => `${String(t.from)}>${t.to}`));
    for (const from of [null, ...RUN_STATUSES]) {
      for (const to of RUN_STATUSES) {
        expect(canTransitionRun(from, to), `${String(from)} -> ${to}`).toBe(
          allowed.has(`${String(from)}>${to}`),
        );
      }
    }
    for (const terminal of ['succeeded', 'failed', 'cancelled'] as const) {
      expect(isTerminalRun(terminal)).toBe(true);
      for (const to of RUN_STATUSES) expect(canTransitionRun(terminal, to)).toBe(false);
    }
    expect(isTerminalRun('waiting_approval')).toBe(false);
    expect(canTransitionRun('queued', 'succeeded')).toBe(false);
    expect(canTransitionRun('waiting_approval', 'failed')).toBe(false);
  });

  it('REQ-020: throws illegal_transition on a refused run transition', () => {
    expect(() => {
      assertRunTransition('running', 'succeeded');
    }).not.toThrow();
    expect(() => {
      assertRunTransition('succeeded', 'running');
    }).toThrow(DomainError);
    expect(() => {
      assertRunTransition('cancelled', 'running');
    }).toThrow(
      expect.objectContaining({
        code: 'illegal_transition',
        message: 'run cannot go from cancelled to running',
      }),
    );
  });

  it.each([
    ['docs/architecture/SAD.md', '## 8. Run state machine'],
    ['README.md', '```mermaid\nstateDiagram-v2'],
  ])('REQ-020: the run diagram in %s is the one generated from the table', (file, anchor) => {
    const doc = readFileSync(new URL(`../../../../../${file}`, import.meta.url), 'utf8');
    const section = doc.slice(doc.indexOf(anchor));
    const block = /```mermaid\n([\s\S]*?)```/.exec(section)?.[1];
    expect(block).toBe(runStateDiagram());
  });
});

describe('step state machine', () => {
  it('REQ-020: allows the SAD section 8 step transitions and treats three statuses as open', () => {
    expect([...STEP_STATUSES]).toEqual([
      'dispatching',
      'retry_wait',
      'waiting',
      'succeeded',
      'failed',
      'cancelled',
    ]);
    expect(STEP_STATUSES.filter(isOpenStep)).toEqual(['dispatching', 'retry_wait', 'waiting']);

    expect(canTransitionStep(null, 'dispatching')).toBe(true);
    expect(canTransitionStep(null, 'waiting')).toBe(true);
    expect(canTransitionStep(null, 'cancelled')).toBe(false);
    expect(canTransitionStep('dispatching', 'retry_wait')).toBe(true);
    expect(canTransitionStep('dispatching', 'waiting')).toBe(false);
    expect(canTransitionStep('dispatching', 'dispatching')).toBe(false);
    expect(canTransitionStep('retry_wait', 'dispatching')).toBe(true);
    expect(canTransitionStep('retry_wait', 'retry_wait')).toBe(true);
    expect(canTransitionStep('waiting', 'succeeded')).toBe(true);
    expect(canTransitionStep('waiting', 'failed')).toBe(true);
    expect(canTransitionStep('waiting', 'dispatching')).toBe(false);
    for (const final of ['succeeded', 'failed', 'cancelled'] as const) {
      for (const to of STEP_STATUSES) expect(canTransitionStep(final, to)).toBe(false);
    }
  });

  it('REQ-020: throws illegal_transition on a refused step transition', () => {
    expect(() => {
      assertStepTransition('succeeded', 'dispatching');
    }).toThrow(
      expect.objectContaining({
        code: 'illegal_transition',
        message: 'step cannot go from succeeded to dispatching',
      }),
    );
  });
});
