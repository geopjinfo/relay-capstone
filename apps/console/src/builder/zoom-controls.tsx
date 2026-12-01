import type { JSX } from 'react';
import { Panel, useReactFlow } from '@xyflow/react';
import { Button } from '../components/button.js';

/**
 * Zoom in, out and fit, as named buttons in a toolbar. React Flow's own Controls panel carries
 * an aria-label on a div with no role, which axe rejects. Keys and the minimap are REQ-515.
 */
export function ZoomControls(): JSX.Element {
  const flow = useReactFlow();
  return (
    <Panel position="top-right" role="toolbar" aria-label="Zoom" className="flex gap-1">
      <Button
        variant="secondary"
        className="px-2! py-0.5! text-xs"
        onClick={() => void flow.zoomIn()}
      >
        Zoom in
      </Button>
      <Button
        variant="secondary"
        className="px-2! py-0.5! text-xs"
        onClick={() => void flow.zoomOut()}
      >
        Zoom out
      </Button>
      <Button
        variant="secondary"
        className="px-2! py-0.5! text-xs"
        onClick={() => void flow.fitView()}
      >
        Fit
      </Button>
    </Panel>
  );
}
