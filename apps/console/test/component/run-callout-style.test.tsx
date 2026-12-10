// @vitest-environment jsdom
import '../support/dom.js';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { RunCallouts } from '../../src/components/run-callouts.js';
import { axeViolations } from '../support/axe.js';
import { runOf, stepOf } from '../support/fixtures.js';

const stepHref = (seq: number): string => `#/runs/run_1?step=${String(seq)}`;
const T = '2026-12-10T08:00:00.000Z';

const failed = runOf('wf_slow_fulfillment', {
  status: 'failed',
  error: { code: 'upstream_http', message: 'order_action answered 503', node_id: 'fulfil' },
  steps: [stepOf({ step_seq: 1, node_id: 'fulfil', type: 'order_action', status: 'failed' })],
});

const retrying = runOf('wf_slow_fulfillment', {
  status: 'running',
  error: null,
  finished_at: null,
  duration_ms: null,
  steps: [
    stepOf({
      step_seq: 1,
      node_id: 'fulfil',
      type: 'order_action',
      status: 'retry_wait',
      attempt: 2,
      finished_at: null,
      duration_ms: null,
      next_attempt_at: T,
    }),
  ],
});

const delayed = runOf('wf_slow_fulfillment', {
  status: 'running',
  error: null,
  finished_at: null,
  duration_ms: null,
  steps: [
    stepOf({
      step_seq: 1,
      node_id: 'cool_off',
      type: 'delay',
      status: 'waiting',
      resume_at: T,
      finished_at: null,
      duration_ms: null,
    }),
  ],
});

describe('run callouts as in the app preview (REQ-303)', () => {
  it.each([
    ['Run error', failed, 'danger', 'border-l-danger-solid', 'bg-danger-subtle'],
    ['Retrying', retrying, 'warning', 'border-l-warning-solid', 'bg-warning-subtle'],
    ['Waiting', delayed, 'neutral', 'border-l-border-strong', 'bg-subtle'],
  ] as const)(
    'REQ-303: the %s callout is tinted with a rule on its leading edge, a hairline elsewhere and an icon',
    async (name, run, tone, rule, tint) => {
      render(
        <main>
          <RunCallouts run={run} now={Date.parse(T) - 60_000} stepHref={stepHref} />
        </main>,
      );
      const note = screen.getByRole('note', { name });
      expect(note).toHaveAttribute('data-callout', tone);
      expect(note).toHaveClass('border', 'border-border', 'border-l-2', rule, tint);
      // No full coloured box: the tone colours only the leading edge.
      expect(note.className).not.toMatch(/(^|\s)border-(danger|warning)-solid(\s|$)/);
      const icon = note.querySelector(':scope > svg');
      expect(icon).toHaveAttribute('aria-hidden', 'true');
      expect(await axeViolations(document.body)).toEqual([]);
    },
  );
});
