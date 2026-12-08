// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { RedactedDefinition, VersionDetail, VersionList } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { pageHeading, renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';
const NOW = workflowFor(WF);
const DRAFT = NOW.definition;
// Version 1 opened with a note step the draft has since dropped.
const V1: RedactedDefinition = {
  ...DRAFT,
  entry: 'old_note',
  nodes: [
    { id: 'old_note', type: 'notify', params: { message: 'Heads up' }, next: DRAFT.entry },
    ...DRAFT.nodes,
  ],
};

const history = (versions: VersionList['versions']): VersionList => ({
  workflow_id: WF,
  published_version: versions.length === 0 ? null : 1,
  draft_changed: true,
  versions,
  next_before: null,
});

const detail: VersionDetail = {
  version: 1,
  created_at: '2026-11-29T10:00:00.000Z',
  serving: true,
  git: null,
  workflow_id: WF,
  definition: V1,
};

async function openBuilder(
  versions: VersionList['versions'] = [
    { version: 1, created_at: detail.created_at, serving: true, git: null },
  ],
) {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      [`GET /workflows/${WF}`]: () => json(200, NOW),
      'GET /catalog': () => json(200, { nodes: [], triggers: [] }),
      'POST /workflows/validate': () => json(200, { ok: true, errors: [], warnings: [], lint: [] }),
      [`GET /workflows/${WF}/versions`]: () => json(200, history(versions)),
      [`GET /workflows/${WF}/versions/1`]: () => json(200, detail),
    },
  });
  await pageHeading(/^Builder/);
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  const user = userEvent.setup();
  const section = screen.getByRole('region', { name: 'Compare with a version' });
  return { ...view, canvas, user, section };
}

const versionCalls = (calls: { path: string }[]) =>
  calls.filter((c) => c.path.includes('/versions')).length;

describe('version diff restore (REQ-325 part two)', () => {
  it('REQ-325: reads no version until Compare is pressed, then lists the step only the version has', async () => {
    const { calls, user, section } = await openBuilder();
    expect(versionCalls(calls)).toBe(0);
    await user.click(within(section).getByRole('button', { name: 'Compare' }));
    const list = await within(section).findByRole('list', { name: 'Steps only version 1 has' });
    expect(within(list).getByText('old_note')).toBeInTheDocument();
    const graph = await within(section).findByRole('group', { name: 'Version changes graph' });
    expect(
      await within(graph).findByRole('button', { name: 'Restore old_note' }),
    ).toBeInTheDocument();
    expect(
      within(section).getByText(
        /From version 1 to this draft: 0 steps added, 0 steps changed, 1 step removed/,
      ),
    ).toBeInTheDocument();
    expect(await axeViolations(section)).toEqual([]);
  });

  it('REQ-325: Restore puts the step back where the version had it, selects it, and Undo takes it out', async () => {
    const { user, section, canvas } = await openBuilder();
    await user.click(within(section).getByRole('button', { name: 'Compare' }));
    const list = await within(section).findByRole('list', { name: 'Steps only version 1 has' });
    await user.click(within(list).getByRole('button', { name: 'Restore old_note' }));
    expect(screen.getByRole('status')).toHaveTextContent('Restored old_note, after the trigger.');
    expect(screen.getByRole('heading', { name: 'Step old_note' })).toHaveFocus();
    expect(await within(canvas).findByText('old_note')).toBeInTheDocument();
    expect(
      await within(section).findByText('The draft has every step version 1 has.'),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(within(canvas).queryByText('old_note')).toBeNull();
    });
    expect(
      await within(section).findByRole('list', { name: 'Steps only version 1 has' }),
    ).toBeInTheDocument();
  });

  it('REQ-325: the ghost card on the graph restores its step too', async () => {
    const { user, section, canvas } = await openBuilder();
    await user.click(within(section).getByRole('button', { name: 'Compare' }));
    const graph = await within(section).findByRole('group', { name: 'Version changes graph' });
    await user.click(await within(graph).findByRole('button', { name: 'Restore old_note' }));
    expect(await within(canvas).findByText('old_note')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Step old_note' })).toHaveFocus();
    await waitFor(() => {
      expect(within(graph).queryByRole('button', { name: 'Restore old_note' })).toBeNull();
    });
  });

  it('REQ-325: says so when nothing is published to compare with', async () => {
    const { user, section } = await openBuilder([]);
    await user.click(within(section).getByRole('button', { name: 'Compare' }));
    expect(
      await within(section).findByText(
        'Nothing is published yet, so there is no version to compare with.',
      ),
    ).toBeInTheDocument();
  });
});
