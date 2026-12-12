// @vitest-environment jsdom
import '../support/dom.js';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { EvalSuite, WorkspaceRole } from '@relay/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { json, type Recorded, type Responder } from '../support/fake-api.js';
import { renderSignedIn, TEST_SESSION } from '../support/render.js';

// REQ-283, D-2976: the evals page edits a suite's cases and saves them as a new version.

afterEach(() => {
  vi.restoreAllMocks();
});

const AT = '2026-12-08T07:00:00.000000Z';
const refund = { id: 'refund', input: { subject: 'refund' }, expected: { category: 'billing' } };
const suite: EvalSuite = {
  name: 'triage',
  version: 2,
  model: null,
  case_count: 1,
  created_by: 'usr_1',
  created_at: AT,
  prompt: 'Classify: {{trigger.body.subject}}',
  prompt_sha256: 'c'.repeat(64),
  output_schema: { type: 'object', properties: { category: { enum: ['billing', 'bug'] } } },
  cases: [refund],
};
const saved =
  (version: number): Responder =>
  () =>
    json(201, { ...suite, version });
const LATEST = 'The suite changed since that version; the latest is 3';
const conflict: Responder = () =>
  json(409, {
    error: {
      code: 'eval_suite_version_conflict',
      message: LATEST,
      details: [{ code: 'latest_version', path: 'expectedVersion', message: '3' }],
    },
  });

function open(role: WorkspaceRole, routes: Record<string, Responder> = {}) {
  return renderSignedIn({
    hash: '#/ai/evals?suite=triage',
    routes: {
      'GET /auth/session': () => json(200, { ...TEST_SESSION, workspace_role: role }),
      'GET /ops/flags': () =>
        json(200, {
          profile: 'production',
          flags: [
            {
              name: 'RELAY_EVAL_SUITES',
              value: true,
              source: 'env',
              graded: 'forced_off',
              description: 'evals',
            },
          ],
        }),
      'GET /ai/eval-suites': () => json(200, { suites: [suite] }),
      'GET /ai/eval-suites/triage': () => json(200, suite),
      'GET /ai/eval-runs?suite=triage': () => json(200, { runs: [] }),
      'GET /ai/eval-suites/triage/schedule': () =>
        json(404, { error: { code: 'not_found', message: 'x' } }),
      ...routes,
    },
  });
}
const posts = (calls: Recorded[]) => calls.filter((c) => c.method === 'POST');
const setText = (label: string, text: string) => {
  fireEvent.change(screen.getByLabelText(label), { target: { value: text } });
};
const editor = () => screen.getByRole('region', { name: /Edit cases|New suite/ });

describe('eval suite editor', () => {
  it.each<WorkspaceRole>(['viewer', 'approver'])(
    'REQ-283: a %s sees no Edit cases or New suite',
    async (role) => {
      open(role);
      await screen.findByRole('button', { name: 'Run version 2' });
      expect(screen.queryByRole('button', { name: 'Edit cases' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'New suite' })).toBeNull();
    },
  );

  it('REQ-283: an edit saves the cases as the next version with the prompt carried unchanged', async () => {
    const user = userEvent.setup();
    const { calls } = open('editor', { 'POST /ai/eval-suites/triage': saved(3) });
    await user.click(await screen.findByRole('button', { name: 'Edit cases' }));
    expect(within(editor()).queryByText(suite.prompt)).toBeNull();
    setText('Case 1 input', '{"subject":"refund please"}');
    setText('Model (blank for the workers’ default)', 'luna');
    await user.click(screen.getByRole('button', { name: 'Save version 3' }));
    expect(await screen.findByText('Saved version 3.')).toHaveAttribute('role', 'status');
    expect(screen.queryByRole('region', { name: 'Edit cases: triage' })).toBeNull();
    const [post] = posts(calls);
    expect(JSON.parse(post?.body ?? '')).toEqual({
      expectedVersion: 2,
      prompt: suite.prompt,
      output_schema: suite.output_schema,
      model: 'luna',
      cases: [{ ...refund, input: { subject: 'refund please' } }],
    });
  });

  it('REQ-283: a case the save schema refuses blocks the save and says why beside the field', async () => {
    const user = userEvent.setup();
    const { calls } = open('admin');
    await user.click(await screen.findByRole('button', { name: 'Edit cases' }));
    setText('Case 1 id', 'Bad Id');
    setText('Case 1 expected', '{"category":');
    await user.click(screen.getByRole('button', { name: 'Save version 3' }));
    expect(screen.getByLabelText('Case 1 id')).toHaveAccessibleDescription(
      '1 to 64 of a-z, 0-9, _, . and -',
    );
    expect(screen.getByLabelText('Case 1 expected')).toHaveAccessibleDescription('Not valid JSON.');
    expect(posts(calls)).toEqual([]);
  });

  it('REQ-283: a removed case comes back with Undo', async () => {
    const user = userEvent.setup();
    open('owner');
    await user.click(await screen.findByRole('button', { name: 'Edit cases' }));
    await user.click(screen.getByRole('button', { name: 'Remove case 1' }));
    expect(screen.queryByLabelText('Case 1 id')).toBeNull();
    await user.click(await screen.findByRole('button', { name: 'Undo' }));
    expect(await screen.findByLabelText('Case 1 id')).toHaveValue('refund');
  });

  it('REQ-283: pasted cases are checked, then appended', async () => {
    const user = userEvent.setup();
    open('editor');
    await user.click(await screen.findByRole('button', { name: 'Edit cases' }));
    setText('Paste cases (JSON)', '[{"id":"crash","input":{},"expected":{}}]');
    await user.click(screen.getByRole('button', { name: 'Add pasted cases' }));
    expect(screen.getByLabelText('Paste cases (JSON)')).toHaveAccessibleDescription(
      'Case 1: expected: 1 to 20 fields',
    );
    expect(screen.queryByLabelText('Case 2 id')).toBeNull();
    setText(
      'Paste cases (JSON)',
      '[{"id":"crash","input":{"s":"x"},"expected":{"category":"bug"}}]',
    );
    await user.click(screen.getByRole('button', { name: 'Add pasted cases' }));
    expect(screen.getByLabelText('Case 2 id')).toHaveValue('crash');
    expect(screen.getByLabelText('Case 2 expected')).toHaveValue('{"category":"bug"}');
  });

  it('REQ-283: a 422 from the api shows its field errors beside the fields', async () => {
    const user = userEvent.setup();
    open('editor', {
      'POST /ai/eval-suites/triage': () =>
        json(422, {
          error: {
            code: 'invalid_eval_case',
            message: 'a case expects what output_schema can never produce',
            details: [
              {
                code: 'invalid_eval_case',
                path: 'cases.0.expected.category',
                message: '"refunds" is not one of the enum values of "category"',
              },
            ],
          },
        }),
    });
    await user.click(await screen.findByRole('button', { name: 'Edit cases' }));
    setText('Case 1 expected', '{"category":"refunds"}');
    await user.click(screen.getByRole('button', { name: 'Save version 3' }));
    expect(await screen.findByLabelText('Case 1 expected')).toHaveAccessibleDescription(
      '"refunds" is not one of the enum values of "category"',
    );
    expect(screen.getByRole('region', { name: 'Edit cases: triage' })).toBeInTheDocument();
  });

  it('REQ-283: a save that lost the race shows the 409 and keeps the edits', async () => {
    const user = userEvent.setup();
    open('editor', { 'POST /ai/eval-suites/triage': conflict });
    await user.click(await screen.findByRole('button', { name: 'Edit cases' }));
    setText('Case 1 input', '{"subject":"refund please"}');
    await user.click(screen.getByRole('button', { name: 'Save version 3' }));
    const banner = await screen.findByText(LATEST);
    expect(banner.closest('[role="alert"]')).toHaveTextContent('eval_suite_version_conflict');
    expect(screen.getByText(/Someone saved this suite since you opened it/)).toHaveTextContent(
      'your unsaved edits here are dropped',
    );
    expect(screen.getByRole('region', { name: 'Edit cases: triage' })).toBeInTheDocument();
    expect(screen.getByLabelText('Case 1 id')).toHaveValue('refund');
    expect(screen.getByLabelText('Case 1 input')).toHaveValue('{"subject":"refund please"}');
  });

  it('REQ-283: an edit after a failed save clears the stale error', async () => {
    const user = userEvent.setup();
    open('editor', { 'POST /ai/eval-suites/triage': conflict });
    await user.click(await screen.findByRole('button', { name: 'Edit cases' }));
    await user.click(screen.getByRole('button', { name: 'Save version 3' }));
    await screen.findByText(LATEST);
    setText('Case 1 input', '{"subject":"refund please"}');
    expect(screen.queryByText(LATEST)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reload suite' })).toBeNull();
  });

  it('REQ-283: Reload suite after a 409 opens the newest version and drops the edits', async () => {
    const user = userEvent.setup();
    let latest = suite;
    const crash = { id: 'crash', input: { s: 'x' }, expected: { category: 'bug' } };
    const { calls } = open('editor', {
      'GET /ai/eval-suites/triage': () => json(200, latest),
      'POST /ai/eval-suites/triage': (call) => {
        latest = { ...suite, version: 3, case_count: 2, cases: [refund, crash] };
        return conflict(call);
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Edit cases' }));
    setText('Case 1 input', '{"subject":"refund please"}');
    await user.click(screen.getByRole('button', { name: 'Save version 3' }));
    await user.click(await screen.findByRole('button', { name: 'Reload suite' }));
    expect(await screen.findByRole('button', { name: 'Save version 4' })).toBeInTheDocument();
    expect(screen.getByLabelText('Case 1 input')).toHaveValue('{"subject":"refund"}');
    expect(screen.getByLabelText('Case 2 id')).toHaveValue('crash');
    expect(screen.queryByText(LATEST)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Save version 4' }));
    await waitFor(() => {
      expect(posts(calls)).toHaveLength(2);
    });
    expect(JSON.parse(posts(calls)[1]?.body ?? '')).toMatchObject({ expectedVersion: 3 });
  });

  it('REQ-283: Saved version N. does not come back after leaving the suite or opening the editor', async () => {
    const user = userEvent.setup();
    open('editor', { 'POST /ai/eval-suites/triage': saved(3) });
    await user.click(await screen.findByRole('button', { name: 'Edit cases' }));
    await user.click(screen.getByRole('button', { name: 'Save version 3' }));
    await screen.findByText('Saved version 3.');
    window.location.hash = '#/ai/evals';
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: 'triage' })).toBeNull();
    });
    window.location.hash = '#/ai/evals?suite=triage';
    const edit = await screen.findByRole('button', { name: 'Edit cases' });
    expect(screen.queryByText('Saved version 3.')).toBeNull();

    await user.click(edit);
    await user.click(screen.getByRole('button', { name: 'Save version 3' }));
    await screen.findByText('Saved version 3.');
    await user.click(screen.getByRole('button', { name: 'Edit cases' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('Saved version 3.')).toBeNull();
  });

  it('REQ-283: New suite saves version 1 under the name given', async () => {
    const user = userEvent.setup();
    const { calls } = open('editor', { 'POST /ai/eval-suites/billing': saved(1) });
    await screen.findByRole('button', { name: 'Edit cases' });
    await user.click(screen.getByRole('button', { name: 'New suite' }));
    setText('Suite name', 'billing');
    setText('Prompt', 'Classify: {{trigger.body.subject}}');
    setText('Output schema (JSON)', '{"type":"object"}');
    setText('Case 1 id', 'refund');
    setText('Case 1 input', '{"subject":"refund"}');
    setText('Case 1 expected', '{"category":"billing"}');
    await user.click(screen.getByRole('button', { name: 'Save version 1' }));
    expect(await screen.findByText('Saved version 1.')).toHaveAttribute('role', 'status');
    const [post] = posts(calls);
    expect(post?.path).toBe('/ai/eval-suites/billing');
    expect(JSON.parse(post?.body ?? '')).toMatchObject({ expectedVersion: 0, model: null });
  });
});
