// @vitest-environment jsdom
import '../support/dom.js';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { TestCase, TestCaseRunResponse } from '@relay/contract';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { pageHeading, renderConsole, renderSignedIn, TEST_SESSION } from '../support/render.js';

const WF = workflowFor('wf_support_triage');
const BASE = `/workflows/${WF.id}/test-cases`;
const AT = '2026-12-08T10:00:00.000Z';

const REFUND: TestCase = {
  name: 'refund-goes-to-approval',
  case: {
    trigger: { body: { message: 'I want my money back' } },
    expect: {
      status: 'cancelled',
      path: ['classify', 'route'],
      sends: ['notify_customer'],
      outputs: { classify: { category: 'refund_request' } },
    },
  },
  revision: 2,
  updated_at: AT,
};
const PLAIN: TestCase = {
  name: 'question',
  case: { trigger: { body: { message: 'Where is my order?' } } },
  revision: 1,
  updated_at: AT,
};

const RUN: TestCaseRunResponse = {
  workflow_id: WF.id,
  passed: 1,
  failed: 1,
  results: [
    {
      name: 'refund-goes-to-approval',
      status: 'failed',
      mismatches: ['expected status: cancelled, got succeeded'],
      end_status: 'succeeded',
      steps_executed: 4,
    },
    {
      name: 'question',
      status: 'passed',
      mismatches: [],
      end_status: 'succeeded',
      steps_executed: 3,
    },
  ],
};

function openTests(routes: Record<string, Responder> = {}) {
  return renderSignedIn({
    hash: `#/workflows/${WF.id}/tests`,
    routes: {
      [`GET /workflows/${WF.id}`]: () => json(200, WF),
      [`GET ${BASE}`]: () => json(200, { test_cases: [REFUND, PLAIN] }),
      ...routes,
    },
  });
}

const card = (name: string) => screen.getByRole('listitem', { name });

describe('workflow Tests page (REQ-337)', () => {
  it('REQ-337: lists each saved case with what it expects, in words', async () => {
    openTests();
    await pageHeading(`Tests: ${WF.name}`);
    const refund = await screen.findByRole('listitem', { name: REFUND.name });
    expect(within(refund).getByText('cancelled')).toBeInTheDocument();
    expect(within(refund).getByText('classify → route')).toBeInTheDocument();
    expect(within(refund).getByText('notify_customer')).toBeInTheDocument();
    expect(within(refund).getByText('classify')).toBeInTheDocument();
    expect(within(refund).getByText(/^saved/)).toHaveTextContent(/saved \S/);
    expect(within(refund).getByText('Not run yet')).toBeInTheDocument();
    // No `expect`: the old rule, which the case still passes by.
    expect(within(card(PLAIN.name)).getByText('succeeded or stopped')).toBeInTheDocument();
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-337: Run all tests shows the counts and each case’s pass or fail with its lines', async () => {
    let release = (): void => undefined;
    const view = openTests({
      [`POST ${BASE}/run`]: () =>
        new Promise<Response>((resolve) => {
          release = () => {
            resolve(json(200, RUN));
          };
        }),
    });
    await pageHeading(`Tests: ${WF.name}`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Run all tests' }));
    expect(screen.getByRole('status')).toHaveTextContent('Running 2 test cases…');
    const running = screen.getByRole('button', { name: 'Running tests…' });
    expect(running).toHaveAttribute('aria-disabled', 'true');
    await user.click(running);
    expect(view.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    release();
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('1 passed, 1 failed');
    });
    const refund = card(REFUND.name);
    expect(within(refund).getByText('Failed')).toBeInTheDocument();
    expect(within(refund).getByText(/ended succeeded after 4 steps/)).toBeInTheDocument();
    expect(
      within(within(refund).getByRole('list', { name: `Why ${REFUND.name} failed` })).getByText(
        'expected status: cancelled, got succeeded',
      ),
    ).toBeInTheDocument();
    expect(within(card(PLAIN.name)).getByText('Passed')).toBeInTheDocument();
    expect(within(card(PLAIN.name)).queryByRole('list')).toBeNull();
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-337: a case that can’t run says so with the reason', async () => {
    openTests({
      [`POST ${BASE}/run`]: () =>
        json(200, {
          ...RUN,
          results: [
            { ...RUN.results[1], name: PLAIN.name },
            {
              name: REFUND.name,
              status: 'invalid',
              mismatches: ['trigger.body: Required'],
              end_status: null,
              steps_executed: 0,
            },
          ],
        }),
    });
    await pageHeading(`Tests: ${WF.name}`);
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Run all tests' }));
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('1 passed, 1 couldn’t run');
    });
    const refund = card(REFUND.name);
    expect(within(refund).getByText('Couldn’t run')).toBeInTheDocument();
    expect(within(refund).getByText('trigger.body: Required')).toBeInTheDocument();
  });

  it('REQ-337: a full simulator shows an error and keeps the list', async () => {
    openTests({
      [`POST ${BASE}/run`]: () => apiError(429, 'rate_limited', 'The simulator is busy; try again'),
    });
    await pageHeading(`Tests: ${WF.name}`);
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Run all tests' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The simulator is busy');
    expect(card(REFUND.name)).toBeInTheDocument();
  });

  it('REQ-337: Delete removes a case, keeps focus on the page, and Undo puts it back', async () => {
    let cases = [REFUND, PLAIN];
    const view = openTests({
      [`GET ${BASE}`]: () => json(200, { test_cases: cases }),
      [`DELETE ${BASE}/${REFUND.name}`]: () => {
        cases = [PLAIN];
        return new Response(null, { status: 204 });
      },
      [`PUT ${BASE}/${REFUND.name}`]: () => {
        cases = [REFUND, PLAIN];
        return json(200, { ...REFUND, revision: 1 });
      },
    });
    const heading = await pageHeading(`Tests: ${WF.name}`);
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole('button', { name: /^Delete ?refund-goes-to-approval$/ }),
    );
    await waitFor(() => {
      expect(screen.queryByRole('listitem', { name: REFUND.name })).toBeNull();
    });
    expect(heading).toHaveFocus();
    await user.click(await screen.findByRole('button', { name: 'Undo' }));
    expect(await screen.findByRole('listitem', { name: REFUND.name })).toBeInTheDocument();
    const put = view.calls.find((c) => c.method === 'PUT');
    // Create only, so Undo never overwrites a case saved under that name since.
    expect(JSON.parse(put?.body ?? 'null')).toEqual({ case: REFUND.case, revision: 0 });
  });

  it('REQ-337: two quick deletes each get their own Undo window and hold their own button', async () => {
    const answers: (() => void)[] = [];
    const view = openTests({
      [`DELETE ${BASE}/${REFUND.name}`]: () =>
        new Promise<Response>((resolve) => {
          answers.push(() => {
            resolve(new Response(null, { status: 204 }));
          });
        }),
      [`DELETE ${BASE}/${PLAIN.name}`]: () =>
        new Promise<Response>((resolve) => {
          answers.push(() => {
            resolve(new Response(null, { status: 204 }));
          });
        }),
    });
    await pageHeading(`Tests: ${WF.name}`);
    const user = userEvent.setup();
    const first = await screen.findByRole('button', { name: /^Delete ?refund-goes-to-approval$/ });
    await user.click(first);
    await user.click(screen.getByRole('button', { name: /^Delete ?question$/ }));
    // The first is still in flight: its button stays held after the second delete starts.
    expect(first).toHaveAttribute('aria-disabled', 'true');
    await user.click(first);
    expect(view.calls.filter((c) => c.method === 'DELETE')).toHaveLength(2);
    await waitFor(() => {
      expect(answers).toHaveLength(2);
    });
    answers[0]?.();
    expect(await screen.findByText(`Deleted test case ${REFUND.name}`)).toBeInTheDocument();
    answers[1]?.();
    expect(await screen.findByText(`Deleted test case ${PLAIN.name}`)).toBeInTheDocument();
  });

  it('REQ-337: a failed delete shows its error on that case, and the next run clears it', async () => {
    openTests({
      [`DELETE ${BASE}/${REFUND.name}`]: () => apiError(500, 'internal_error', 'Delete broke'),
      [`POST ${BASE}/run`]: () => json(200, RUN),
    });
    await pageHeading(`Tests: ${WF.name}`);
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole('button', { name: /^Delete ?refund-goes-to-approval$/ }),
    );
    expect(await within(card(REFUND.name)).findByRole('alert')).toHaveTextContent('Delete broke');
    expect(within(card(PLAIN.name)).queryByRole('alert')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Run all tests' }));
    await waitFor(() => {
      expect(within(card(REFUND.name)).queryByRole('alert')).toBeNull();
    });
  });

  it('REQ-337: a case edited elsewhere after a run drops its old result and says to run again', async () => {
    let refund = REFUND;
    openTests({
      [`GET ${BASE}`]: () => json(200, { test_cases: [refund, PLAIN] }),
      [`POST ${BASE}/run`]: () => json(200, RUN),
    });
    await pageHeading(`Tests: ${WF.name}`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Run all tests' }));
    expect(await within(card(REFUND.name)).findByText('Failed')).toBeInTheDocument();
    refund = { ...REFUND, revision: REFUND.revision + 1, updated_at: '2026-12-08T11:00:00.000Z' };
    act(() => {
      window.dispatchEvent(new Event('visibilitychange'));
    });
    expect(
      await within(card(REFUND.name)).findByText('Edited since the last run'),
    ).toBeInTheDocument();
    expect(within(card(REFUND.name)).queryByText('Failed')).toBeNull();
    expect(within(card(REFUND.name)).queryByRole('list')).toBeNull();
    expect(within(card(PLAIN.name)).getByText('Passed')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(
      'Some cases changed since this run. Run all tests again to check them.',
    );
  });

  it('REQ-337: a workflow saved elsewhere after a run drops every old result', async () => {
    let workflow = WF;
    openTests({
      [`GET /workflows/${WF.id}`]: () => json(200, workflow),
      [`POST ${BASE}/run`]: () => json(200, RUN),
    });
    await pageHeading(`Tests: ${WF.name}`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Run all tests' }));
    expect(await within(card(PLAIN.name)).findByText('Passed')).toBeInTheDocument();
    workflow = { ...WF, updated_at: '2026-12-08T12:00:00.000Z' };
    act(() => {
      window.dispatchEvent(new Event('visibilitychange'));
    });
    expect(
      await within(card(PLAIN.name)).findByText('The workflow changed since the last run'),
    ).toBeInTheDocument();
    expect(within(card(REFUND.name)).getByText('The workflow changed since the last run'));
    expect(screen.queryByText('Passed')).toBeNull();
    expect(screen.queryByText('Failed')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent(
      'The workflow changed since this run. Run all tests again to check it.',
    );
  });

  it.each(['viewer', 'approver'] as const)(
    'REQ-337: a %s sees the cases and can run them, with no Delete',
    async (role) => {
      openTests({
        'GET /auth/session': () => json(200, { ...TEST_SESSION, workspace_role: role }),
      });
      await pageHeading(`Tests: ${WF.name}`);
      await screen.findByRole('listitem', { name: REFUND.name });
      expect(screen.queryByRole('button', { name: /^Delete/ })).toBeNull();
      expect(screen.getByRole('button', { name: 'Run all tests' })).toBeInTheDocument();
    },
  );

  it('REQ-337: no saved cases shows how to add some', async () => {
    openTests({ [`GET ${BASE}`]: () => json(200, { test_cases: [] }) });
    await pageHeading(`Tests: ${WF.name}`);
    const empty = await screen.findByRole('region', { name: 'No test cases yet' });
    expect(empty).toHaveTextContent(`relay/tests/${WF.id}/`);
    expect(empty).toHaveTextContent('Save as a test case');
    expect(empty).toHaveTextContent(`PUT /workflows/${WF.id}/test-cases/<name>`);
    expect(empty).toHaveTextContent('{case, revision}');
    expect(screen.queryByRole('button', { name: 'Run all tests' })).toBeNull();
  });

  it('REQ-337: the graded profile asks for no test cases and says why', async () => {
    const view = openTests({
      'GET /ops/flags': () => json(200, { profile: 'graded', flags: [] }),
    });
    await pageHeading(`Tests: ${WF.name}`);
    expect(
      await screen.findByText(/Saved test cases come with the production profile/),
    ).toBeInTheDocument();
    expect(view.calls.some((c) => c.path.startsWith(BASE))).toBe(false);
  });

  it('REQ-337: the workflow page links to its test cases', async () => {
    renderSignedIn({
      hash: `#/workflows/${WF.id}`,
      routes: {
        [`GET /workflows/${WF.id}`]: () => json(200, WF),
      },
    });
    expect(await screen.findByRole('link', { name: 'Test cases' })).toHaveAttribute(
      'href',
      `#/workflows/${WF.id}/tests`,
    );
  });

  it('REQ-337: a token tab gets a note instead of the Tests page', async () => {
    const view = renderConsole({ hash: `#/workflows/${WF.id}/tests` });
    expect(await screen.findByText(/A token tab can.t open them/)).toBeInTheDocument();
    expect(view.calls.some((c) => c.path.startsWith(BASE))).toBe(false);
  });
});
