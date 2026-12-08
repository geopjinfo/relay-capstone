// @vitest-environment jsdom
import '../support/dom.js';
import { screen, within } from '@testing-library/react';
import type { VersionList, WorkflowDiff } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { json, type Recorded } from '../support/fake-api.js';
import { runOf, workflowFor } from '../support/fixtures.js';
import { pageHeading, renderSignedIn } from '../support/render.js';

const WF = 'wf_expense_approval';
const VERSIONS = `/workflows/${WF}/versions`;

const history = (published: number, draftChanged = false): VersionList => ({
  workflow_id: WF,
  published_version: published,
  draft_changed: draftChanged,
  versions: [
    { version: 2, created_at: '2026-11-30T10:00:00.000Z', serving: published === 2 },
    { version: 1, created_at: '2026-11-29T10:00:00.000Z', serving: published === 1 },
  ],
  next_before: null,
});

const diff = (from: number | 'draft', to: number | 'draft'): WorkflowDiff => ({
  workflow_id: WF,
  from,
  to,
  changes: [{ path: ['limits', 'timeout_seconds'], kind: 'added', after: 120 }],
});

const run = (version?: number) => ({
  ...runOf(WF, { status: 'succeeded' }),
  ...(version === undefined ? {} : { workflow_version: version }),
});

const paths = (calls: Recorded[]) => calls.map((c) => `${c.method} ${c.path}`);

describe('run version (REQ-374)', () => {
  it('REQ-374: a run on an older version says so and links to that comparison', async () => {
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        'GET /runs/run_1': () => json(200, run(1)),
        [`GET ${VERSIONS}`]: () => json(200, history(2)),
      },
    });
    await pageHeading('Run run_1');
    const note = await screen.findByText(/^Ran on v1/);
    const link = await within(note).findByRole('link', { name: 'current v2' });
    expect(link).toHaveAttribute('href', `#/workflows/${WF}?from=1&to=2`);
  });

  it('REQ-374: a run on the serving version names it with no comparison', async () => {
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        'GET /runs/run_1': () => json(200, run(2)),
        [`GET ${VERSIONS}`]: () => json(200, history(2)),
      },
    });
    await pageHeading('Run run_1');
    expect(await screen.findByText('Ran on v2')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /^current v/ })).toBeNull();
  });

  it('REQ-374: a run without a version shows no note and reads no history', async () => {
    const { calls } = renderSignedIn({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, run()) },
    });
    await pageHeading('Run run_1');
    await screen.findByRole('link', { name: run().workflow_name });
    expect(screen.queryByText(/^Ran on v/)).toBeNull();
    expect(paths(calls)).not.toContain(`GET ${VERSIONS}`);
  });

  it('REQ-374: the comparison link opens the workflow page on those two versions', async () => {
    const { calls } = renderSignedIn({
      hash: `#/workflows/${WF}?from=1&to=2`,
      routes: {
        [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)),
        [`GET /stats/workflows?workflowId=${WF}`]: () =>
          json(200, {
            from: '2026-11-30T12:00:00.000Z',
            to: '2026-12-01T12:00:00.000Z',
            workflows: [],
          }),
        [`GET ${VERSIONS}`]: () => json(200, history(2, true)),
        [`GET /workflows/${WF}/diff?from=1&to=2`]: () => json(200, diff(1, 2)),
        [`GET /workflows/${WF}/diff?from=2&to=draft`]: () => json(200, diff(2, 'draft')),
        [`GET /audit-events?targetType=workflow&targetId=${WF}`]: () =>
          json(200, { events: [], next_cursor: null }),
      },
    });
    expect(await screen.findByText('1 change from version 1 to version 2.')).toBeVisible();
    expect(paths(calls)).not.toContain(`GET /workflows/${WF}/diff?from=2&to=draft`);
  });
});
