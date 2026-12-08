// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import type { StepRetries } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { json, type Recorded, type Responder } from '../support/fake-api.js';
import { runOf, stepOf } from '../support/fixtures.js';
import { pageHeading, renderSignedIn } from '../support/render.js';

const WF = 'wf_expense_approval';
const RETRIES = 'GET /runs/run_1/steps/1/retries';

const failedRun = (status: 'failed' | 'retry_wait' = 'failed') =>
  runOf(WF, {
    status: status === 'failed' ? 'failed' : 'running',
    steps: [
      stepOf({
        step_seq: 1,
        node_id: 'notify_manager',
        type: 'notify',
        status,
        attempt: 3,
        error: { code: 'upstream_timeout', message: 'timed out' },
        next_attempt_at: status === 'retry_wait' ? '2026-11-27T10:00:09.000Z' : null,
      }),
    ],
  });

const explained = (over: Partial<StepRetries> = {}): StepRetries => ({
  run_id: 'run_1',
  step_seq: 1,
  node_id: 'notify_manager',
  policy: {
    source: 'worker',
    version: null,
    max_attempts: 3,
    base_ms: 1_000,
    cap_ms: 3_000,
    retry_on: null,
  },
  attempts: [
    {
      attempt: 1,
      outcome: 'retried',
      error_code: null,
      status: null,
      class: 'transient',
      reason: 'transient',
      backoff_ms: { min: 500, max: 999 },
    },
    {
      attempt: 2,
      outcome: 'retried',
      error_code: null,
      status: null,
      class: 'transient',
      reason: 'transient',
      backoff_ms: { min: 1_000, max: 1_999 },
    },
    {
      attempt: 3,
      outcome: 'failed',
      error_code: 'upstream_timeout',
      status: null,
      class: null,
      reason: 'attempts_exhausted',
      backoff_ms: null,
    },
  ],
  next_attempt_at: null,
  ...over,
});

const paths = (calls: Recorded[]) => calls.map((c) => `${c.method} ${c.path}`);

async function openStep(routes: Record<string, Responder>) {
  const rendered = renderSignedIn({ hash: '#/runs/run_1?step=1', routes });
  await pageHeading('Run run_1');
  await screen.findByRole('heading', { name: /^Step 1: notify_manager/ });
  return rendered;
}

describe('retry card (REQ-386)', () => {
  it('REQ-386: a failed step shows the rule, each wait and why the last attempt stopped', async () => {
    await openStep({
      'GET /runs/run_1': () => json(200, failedRun()),
      [RETRIES]: () => json(200, explained()),
    });
    const card = await screen.findByRole('region', { name: 'Retries' });
    expect(
      await within(card).findByText(
        'Worker rule: up to 3 attempts; waits start at 1.0 s and double up to 3.0 s.',
      ),
    ).toBeInTheDocument();
    const items = within(card)
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    expect(items).toEqual([
      'Attempt 1: failed, a temporary error, so it was retried after a wait between 500 ms and 1.0 s.',
      'Attempt 2: failed, a temporary error, so it was retried after a wait between 1.0 s and 2.0 s.',
      'Attempt 3: failed (upstream_timeout). Not retried: all 3 attempts were used.',
    ]);
  });

  it('REQ-386: a node policy names its version and codes, and a pending retry its time', async () => {
    await openStep({
      'GET /runs/run_1': () => json(200, failedRun('retry_wait')),
      [RETRIES]: () =>
        json(
          200,
          explained({
            policy: {
              source: 'node',
              version: 2,
              max_attempts: 5,
              base_ms: 200,
              cap_ms: 1_000,
              retry_on: ['upstream_timeout'],
            },
            attempts: [],
            next_attempt_at: '2026-11-27T10:00:09.000Z',
          }),
        ),
    });
    const card = await screen.findByRole('region', { name: 'Retries' });
    expect(
      await within(card).findByText(
        /^This step's retry policy, version 2: up to 5 attempts, retries upstream_timeout;/,
      ),
    ).toBeInTheDocument();
    expect(within(card).getByText(/^Next attempt at/)).toBeInTheDocument();
  });

  it('REQ-386: each stop reason reads in words', async () => {
    const last = (
      reason: StepRetries['attempts'][number]['reason'],
      status: number | null = null,
    ) =>
      explained({
        attempts: [
          {
            attempt: 1,
            outcome: 'failed',
            error_code: status === null ? 'code_error' : 'upstream_http',
            status,
            class: 'permanent',
            reason,
            backoff_ms: null,
          },
        ],
      });
    await openStep({
      'GET /runs/run_1': () => json(200, failedRun()),
      [RETRIES]: () => json(200, last('permanent_status', 404)),
    });
    expect(
      await screen.findByText(
        'Attempt 1: failed (upstream_http). Not retried: HTTP 404 means the request itself was refused.',
      ),
    ).toBeInTheDocument();
  });

  it('REQ-386: a step that succeeded first time asks for nothing', async () => {
    const { calls } = await openStep({
      'GET /runs/run_1': () =>
        json(
          200,
          runOf(WF, {
            steps: [stepOf({ step_seq: 1, node_id: 'notify_manager', type: 'notify' })],
          }),
        ),
    });
    await waitFor(() => {
      expect(paths(calls)).toContain('GET /ops/flags');
    });
    expect(paths(calls)).not.toContain(RETRIES);
  });

  it('REQ-386: a graded api has no retries route, so the card never asks', async () => {
    const graded = await openStep({
      'GET /ops/flags': () => json(200, { profile: 'graded', flags: [] }),
      'GET /runs/run_1': () => json(200, failedRun()),
    });
    await screen.findAllByRole('note', { name: 'Step error' });
    await waitFor(() => {
      expect(paths(graded.calls)).toContain('GET /ops/flags');
    });
    expect(paths(graded.calls)).not.toContain(RETRIES);
    expect(screen.queryByRole('region', { name: 'Retries' })).toBeNull();
  });

  it('REQ-386: the Retries card has no axe violations', async () => {
    await openStep({
      'GET /runs/run_1': () => json(200, failedRun()),
      [RETRIES]: () => json(200, explained()),
    });
    await screen.findAllByRole('listitem');
    expect(await axeViolations(document.body)).toEqual([]);
  });
});
