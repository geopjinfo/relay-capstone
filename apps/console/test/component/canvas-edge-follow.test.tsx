// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import type { ReactFlow as ReactFlowType } from '@xyflow/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Canvas } from '../../src/builder/canvas.js';
import { InsertContext } from '../../src/builder/insert-edge.js';
import { buildGraph } from '../../src/builder/graph-model.js';
import { workflowFor } from '../support/fixtures.js';

const pans = vi.hoisted(() => ({
  setViewport:
    vi.fn<(view: { x: number; y: number; zoom: number }, options?: object) => Promise<boolean>>(),
  setCenter: vi.fn(),
}));

// jsdom measures nothing, so the pan calls are watched and the viewport is a fixed one.
vi.mock('@xyflow/react', async (importOriginal) => {
  const real = await importOriginal<
    Record<string, unknown> & { ReactFlow: typeof ReactFlowType }
  >();
  const ReactFlow = (props: ComponentProps<typeof real.ReactFlow>) => (
    <real.ReactFlow
      {...props}
      onInit={(instance) => {
        props.onInit?.({
          ...instance,
          getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
          setViewport: pans.setViewport,
          setCenter: pans.setCenter,
        });
      }}
    />
  );
  return { ...real, ReactFlow };
});

afterEach(() => {
  vi.restoreAllMocks();
  pans.setViewport.mockClear();
  pans.setCenter.mockClear();
});

describe('arrow move edge-follow (REQ-518)', () => {
  it('REQ-518: an arrow move near the edge pans by the edge-follow delta, not a centring pan', async () => {
    // A viewport narrower than the layout puts the moved card past its right edge.
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(300);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(4000);
    const { container } = render(
      <InsertContext.Provider value={() => undefined}>
        <Canvas
          graph={buildGraph(workflowFor('wf_support_triage').definition)}
          label="Builder canvas"
          mode="edit"
        />
      </InsertContext.Provider>,
    );
    await screen.findByText('classify');
    const card = container.querySelector('[data-id="route"]');
    if (!(card instanceof HTMLElement)) throw new Error('no card');
    act(() => {
      card.focus();
    });
    fireEvent.keyDown(card, { key: 'Enter' });
    pans.setViewport.mockClear();
    pans.setCenter.mockClear();
    fireEvent.keyDown(card, { key: 'ArrowRight' });
    await vi.waitFor(() => {
      expect(pans.setViewport).toHaveBeenCalled();
    });
    expect(pans.setCenter).not.toHaveBeenCalled();
    const last = pans.setViewport.mock.calls.at(-1);
    if (last === undefined) throw new Error('no pan');
    const [view, options] = last;
    expect(options).toEqual({ duration: 0 });
    expect(view.x).toBeLessThan(0);
    expect(view.y).toBe(0);
    expect(view.zoom).toBe(1);
  });
});
