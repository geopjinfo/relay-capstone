// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Canvas } from '../../src/builder/canvas.js';
import { buildGraph } from '../../src/builder/graph-model.js';
import type { Group } from '../../src/builder/groups.js';
import { workflowFor } from '../support/fixtures.js';
import type * as Layout from '../../src/builder/layout.js';

const laidOut = vi.hoisted(() => ({ count: 0 }));
vi.mock('../../src/builder/layout.js', async (original) => {
  const real = await original<typeof Layout>();
  return {
    ...real,
    layoutGraph: (...args: Parameters<typeof real.layoutGraph>) => {
      laidOut.count += 1;
      return real.layoutGraph(...args);
    },
  };
});

// REQ-326 part five: folding stays off the hot path a settings edit takes (part one, E-022).
describe('group folds and the layout (REQ-326 part five)', () => {
  it('REQ-326: a new groupOf with the same folds lays nothing out again', async () => {
    const graph = buildGraph(workflowFor('wf_support_triage').definition);
    const groups: readonly Group[] = [{ id: 'g1', label: 'Intake', collapsed: true }];
    const view = (groupOf: Record<string, string>, named = groups) => (
      <Canvas graph={graph} label="Builder canvas" mode="edit" groups={named} groupOf={groupOf} />
    );
    const { rerender } = render(view({ classify: 'g1', route: 'g1' }));
    await screen.findByRole('group', { name: 'Group Intake, folded: 2 steps' });
    const before = laidOut.count;
    // A settings edit makes a new groupOf; an open group's rename makes new groups.
    rerender(view({ classify: 'g1', route: 'g1' }));
    rerender(
      view({ classify: 'g1', route: 'g1', notify_support: 'g2' }, [
        ...groups,
        { id: 'g2', label: 'Renamed' },
      ]),
    );
    expect(laidOut.count).toBe(before);
    // Folding changes the drawing, so that one lays out again.
    rerender(view({ classify: 'g1' }));
    await screen.findByRole('group', { name: 'Group Intake, folded: 1 step' });
    expect(laidOut.count).toBeGreaterThan(before);
  });
});
