// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { TemplatePreview, WorkspaceRole, WorkspaceTemplate } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { pageHeading, renderSignedIn, TEST_SESSION } from '../support/render.js';

// REQ-345: the Save as template dialog on the workflow page.

const WF = 'wf_support_triage';
const PREVIEW = `POST /workflows/${WF}/template-preview`;
const SAVE = 'POST /workspace-templates';
const HASH = 'a1'.repeat(32);
const HASH_2 = 'b2'.repeat(32);

const FLAG = {
  name: 'RELAY_WORKSPACE_TEMPLATES',
  value: true,
  source: 'env',
  graded: 'forced_off',
  description: 'Workspace templates',
};
const flags = (on: boolean) => ({
  'GET /ops/flags': () => json(200, { profile: 'production', flags: on ? [FLAG] : [] }),
});

function preview(hash = HASH): TemplatePreview {
  const { definition, name } = workflowFor(WF);
  return {
    manifest: {
      id: 'support-triage',
      definition: { ...definition, name },
      fields: [{ label: 'Webhook secret', pointer: '/trigger/secret' }],
      samples: [
        {
          name: 'Sample 1',
          fixtures: { trigger: { body: { email: 'user1@example.com', message: 'text 1' } } },
          expected_status: 'succeeded',
        },
        {
          name: 'Sample 2',
          fixtures: { trigger: { body: { count: 3 } } },
          expected_status: 'failed',
        },
      ],
    },
    changes: [
      { kind: 'secret_stripped', sample: null, pointer: '/trigger/secret' },
      { kind: 'sample_anonymised', sample: 'Sample 1', pointer: '/email' },
      { kind: 'sample_anonymised', sample: 'Sample 1', pointer: '/message' },
    ],
    left_out: [{ sample: 'Sample 3', reason: 'the simulation failed: unknown node' }],
    preview_sha256: hash,
  };
}

const saved: WorkspaceTemplate = {
  id: 'support-triage',
  name: 'Support ticket triage',
  source_workflow_id: WF,
  created_by: 'usr_1',
  created_at: '2026-12-08T12:00:00.000Z',
  manifest: preview().manifest,
};

function open(role: WorkspaceRole | undefined, routes: Record<string, Responder> = {}) {
  return renderSignedIn({
    hash: `#/workflows/${WF}`,
    routes: {
      'GET /auth/session': () =>
        json(200, role === undefined ? TEST_SESSION : { ...TEST_SESSION, workspace_role: role }),
      [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)),
      ...flags(true),
      ...routes,
    },
  });
}

const posts = (calls: Recorded[], path: string) =>
  calls.filter((c) => `${c.method} ${c.path}` === path);
const bodyOf = (call: Recorded | undefined): unknown =>
  call?.body === null || call?.body === undefined ? null : JSON.parse(call.body);

async function openDialog(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Save as template…' }));
  return screen.findByRole('alertdialog', { name: 'Save as template' });
}

describe('Save as template (REQ-345)', () => {
  it('REQ-345: preview shows what is stripped and replaced, and confirm saves that preview by its hash', async () => {
    const user = userEvent.setup();
    const { calls } = open('editor', {
      [PREVIEW]: () => json(200, preview()),
      [SAVE]: () => json(201, saved),
    });
    const dialog = await openDialog(user);
    expect(within(dialog).getByRole('textbox', { name: 'Template id' })).toHaveValue(
      'support-triage',
    );
    expect(within(dialog).getByRole('textbox', { name: 'Name' })).toHaveValue(workflowFor(WF).name);
    expect(posts(calls, PREVIEW)).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Preview' }));
    const confirm = await screen.findByRole('alertdialog', {
      name: `Save “${workflowFor(WF).name}” as a template?`,
    });
    expect(bodyOf(posts(calls, PREVIEW)[0])).toEqual({
      template_id: 'support-triage',
      name: workflowFor(WF).name,
    });
    expect(within(confirm).getByRole('heading', { name: '1 secret stripped' })).toBeVisible();
    expect(confirm).toHaveTextContent('/trigger/secret becomes [Redacted]');
    expect(
      within(confirm).getByRole('heading', { name: '2 samples, 2 values replaced' }),
    ).toBeVisible();
    expect(confirm).toHaveTextContent('Sample 1: 2 values replaced, ends succeeded');
    expect(confirm).toHaveTextContent('Sample 2: 0 values replaced, ends failed');
    expect(confirm).toHaveTextContent('Sample 3: the simulation failed: unknown node');
    expect(posts(calls, SAVE)).toHaveLength(0);
    expect(await axeViolations(confirm)).toEqual([]);
    await user.click(within(confirm).getByRole('button', { name: 'Save template' }));
    const status = await screen.findByText(
      'Saved as template support-triage. Only this workspace sees it.',
    );
    expect(bodyOf(posts(calls, SAVE)[0])).toEqual({
      workflow_id: WF,
      template_id: 'support-triage',
      preview_sha256: HASH,
      name: workflowFor(WF).name,
    });
    await waitFor(() => {
      expect(status).toHaveFocus();
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('REQ-345: a workflow changed after the preview is not saved; the dialog asks for a new preview', async () => {
    const user = userEvent.setup();
    const hashes = [HASH, HASH_2];
    let saves = 0;
    const { calls } = open('editor', {
      [PREVIEW]: () => json(200, preview(hashes.shift())),
      [SAVE]: () => {
        saves += 1;
        return saves === 1
          ? apiError(409, 'template_preview_stale', 'the workflow changed')
          : json(201, saved);
      },
    });
    const dialog = await openDialog(user);
    await user.click(within(dialog).getByRole('button', { name: 'Preview' }));
    await user.click(await screen.findByRole('button', { name: 'Save template' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The workflow changed after this preview. Preview it again',
    );
    expect(screen.getByRole('alertdialog', { name: 'Save as template' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Preview' }));
    await user.click(await screen.findByRole('button', { name: 'Save template' }));
    await screen.findByText('Saved as template support-triage. Only this workspace sees it.');
    expect(posts(calls, SAVE).map((c) => bodyOf(c))).toEqual([
      expect.objectContaining({ preview_sha256: HASH }),
      expect.objectContaining({ preview_sha256: HASH_2 }),
    ]);
  });

  it('REQ-345: a bad id sends nothing, and a workflow with no runnable sample is a plain message', async () => {
    const user = userEvent.setup();
    const { calls } = open('editor', {
      [PREVIEW]: () => apiError(409, 'template_needs_sample', 'refused'),
    });
    const dialog = await openDialog(user);
    const id = within(dialog).getByRole('textbox', { name: 'Template id' });
    await user.clear(id);
    await user.type(id, 'Not An Id');
    await user.click(within(dialog).getByRole('button', { name: 'Preview' }));
    expect(id).toHaveAttribute('aria-invalid', 'true');
    expect(id).toHaveAccessibleDescription(/Use lower case letters and digits/);
    expect(posts(calls, PREVIEW)).toHaveLength(0);

    await user.clear(id);
    await user.type(id, 'fresh');
    await user.click(within(dialog).getByRole('button', { name: 'Preview' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'no trigger sample the simulator can run',
    );
    expect(id).toHaveAttribute('aria-invalid', 'false');
  });

  it('REQ-345: a taken id on save is a focused field error; the limit and a failed save keep the preview', async () => {
    const user = userEvent.setup();
    const answers = [
      apiError(503, 'unavailable', 'try again'),
      apiError(409, 'template_limit_reached', 'full'),
      apiError(409, 'template_exists', 'taken'),
    ];
    const { calls } = open('editor', {
      [PREVIEW]: () => json(200, preview()),
      [SAVE]: () => answers.shift() ?? json(201, saved),
    });
    const dialog = await openDialog(user);
    await user.click(within(dialog).getByRole('button', { name: 'Preview' }));
    const confirm = await screen.findByRole('alertdialog', {
      name: `Save “${workflowFor(WF).name}” as a template?`,
    });

    await user.click(within(confirm).getByRole('button', { name: 'Save template' }));
    expect(await within(confirm).findByText(/unavailable/)).toBeInTheDocument();
    expect(within(confirm).getByRole('button', { name: 'Save template' })).toBeVisible();

    await user.click(within(confirm).getByRole('button', { name: 'Save template' }));
    expect(await within(confirm).findByRole('alert')).toHaveTextContent(
      'This workspace has 100 templates',
    );
    expect(within(confirm).getByRole('button', { name: 'Save template' })).toBeVisible();

    await user.click(within(confirm).getByRole('button', { name: 'Save template' }));
    const id = await screen.findByRole('textbox', { name: 'Template id' });
    await waitFor(() => {
      expect(id).toHaveFocus();
    });
    expect(id).toHaveAccessibleDescription(/A template already has this id/);
    expect(posts(calls, PREVIEW)).toHaveLength(1);
    expect(posts(calls, SAVE)).toHaveLength(3);

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'Save as template…' }));
    const again = await screen.findByRole('textbox', { name: 'Template id' });
    expect(again).toHaveAttribute('aria-invalid', 'false');
  });

  it('REQ-345: an error with no plain message shows the api error in the dialog', async () => {
    const user = userEvent.setup();
    open('editor', { [PREVIEW]: () => apiError(429, 'rate_limited', 'simulator busy') });
    const dialog = await openDialog(user);
    await user.click(within(dialog).getByRole('button', { name: 'Preview' }));
    expect(await within(dialog).findByText(/rate_limited/)).toBeInTheDocument();
  });

  it('REQ-345: viewers, approvers, a session with no role and an api with the flag off get no button', async () => {
    for (const role of ['viewer', 'approver', undefined] as const) {
      const view = open(role);
      await pageHeading(workflowFor(WF).name);
      await screen.findByRole('region', { name: 'Last 24 hours' });
      expect(screen.queryByRole('button', { name: 'Save as template…' })).toBeNull();
      view.unmount();
    }
    open('owner', flags(false));
    await pageHeading(workflowFor(WF).name);
    await screen.findByRole('region', { name: 'Last 24 hours' });
    expect(screen.queryByRole('button', { name: 'Save as template…' })).toBeNull();
  });
});
