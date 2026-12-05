import type { JSX } from 'react';
import { Panel, useReactFlow } from '@xyflow/react';
import { Button } from '../components/button.js';

const SMALL = 'px-2! py-0.5! text-xs';

/**
 * Zoom in, out and fit, and Tidy when the canvas can be edited, as named buttons in a toolbar.
 * React Flow's own Controls panel carries an aria-label on a div with no role, which axe
 * rejects. Zoom keys are REQ-515.
 */
export function CanvasToolbar(props: { onTidy?: () => void }): JSX.Element {
  const flow = useReactFlow();
  const { onTidy } = props;
  return (
    <Panel
      position="top-right"
      role="toolbar"
      aria-label="Canvas"
      className="flex max-w-[calc(100%-2rem)] flex-wrap justify-end gap-1"
    >
      {onTidy !== undefined && (
        <Button
          variant="secondary"
          className={SMALL}
          onClick={() => {
            onTidy();
            // After the tidy positions render, so the fit sees them.
            requestAnimationFrame(() => void flow.fitView());
          }}
        >
          Tidy
        </Button>
      )}
      <Button variant="secondary" className={SMALL} onClick={() => void flow.zoomIn()}>
        Zoom in
      </Button>
      <Button variant="secondary" className={SMALL} onClick={() => void flow.zoomOut()}>
        Zoom out
      </Button>
      <Button variant="secondary" className={SMALL} onClick={() => void flow.fitView()}>
        Fit
      </Button>
    </Panel>
  );
}
